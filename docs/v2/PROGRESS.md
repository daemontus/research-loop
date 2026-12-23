# pat-a-mat v2: progress log

Every goal updates this file when it finishes. Newest entries go at the bottom of each section.

**Where to look:**

| Section | What is in it |
| --- | --- |
| [Final report (R5)](#final-report-r5) | **start here**: what was built, deviations from the spec, open questions for the human, recommended next steps — a five-minute read |
| [Tickets](#tickets) | the goal list and the ticket files, ticked |
| [Notes for later tickets](#notes-for-later-tickets) | one entry per finished ticket: where the code is, the seams later tickets extend, gotchas, timings |
| [Decisions for human review](#decisions-for-human-review) | every deviation from the spec, per ticket, oldest first; the acceptance demos of each ticket and R5's review findings and 104-story SPEC traceability sit under it |
| [Milestone summaries](#milestone-summaries) | what a milestone delivers, its known gaps and the revisit list (M1, M2, M3 and M4 are there) |

## Tickets

- [x] 01: Prototype overlay stacking and Checkpoints in rootless Podman  (`01-prototype-overlay-stacking-and-checkpoints-in.md`)
- [x] 02: Freeze v1 and scaffold pat-a-mat  (`02-freeze-v1-and-scaffold-pat-a-mat.md`)
- [x] 03: Tracer bullet: a one-shot Session end to end  (`03-tracer-bullet-a-one-shot-session-end-to-end.md`)
- [x] 04: Durable conversations, plus pause, resume and abort  (`04-durable-conversations-plus-pause-resume-and-abort.md`)
- [x] 05: Providers and Provider limits  (`05-providers-and-provider-limits.md`)
- [x] 06: Layered Sandbox store  (`06-layered-sandbox-store.md`)
- [x] 07: Sandbox sources and export  (`07-sandbox-sources-and-export.md`)
- [x] 08: Environments  (`08-environments.md`)
- [x] 09: Secrets  (`09-secrets.md`)
- [x] 10: Skill library  (`10-skill-library.md`)
- [x] 11: Three-level lazy dashboard  (`11-three-level-lazy-dashboard.md`)
- [x] 12: Container lifecycle  (`12-container-lifecycle.md`)
- [x] 13: Usage and cost  (`13-usage-and-cost.md`)
- [x] 14: Disk and retention  (`14-disk-and-retention.md`)
- [x] 15: Notifications  (`15-notifications.md`)
- [x] 16: CLI  (`16-cli.md`)
- [x] 17: Service install and first-run setup  (`17-service-install-and-first-run-setup.md`)
- [x] 18: Agent definitions, Slots and the generic workflow engine  (`18-agent-definitions-slots-and-the-generic-workflow.md`)
- [x] 19: Planned one-shot  (`19-planned-one-shot.md`)
- [x] 20: Multi-task, one Subagent at a time  (`20-multi-task-one-subagent-at-a-time.md`)
- [x] 21: Parallel Subagents with fast-forward Integration  (`21-parallel-subagents-with-fast-forward-integration.md`)
- [x] 22: Tree limits and token budget  (`22-tree-limits-and-token-budget.md`)
- [x] 23: Parallel tool calls  (`23-parallel-tool-calls.md`)
- [x] 24: Background Jobs  (`24-background-jobs.md`)
- [x] 25: `wait` and the event bus  (`25-wait-and-the-event-bus.md`)
- [x] 26: Compaction framework  (`26-compaction-framework.md`)
- [x] 27: Threshold-summary strategy  (`27-threshold-summary-strategy.md`)
- [x] 28: Triage-walk strategy  (`28-triage-walk-strategy.md`)
- [x] 29: Handoff-restart strategy  (`29-handoff-restart-strategy.md`)
- [x] 30: Git identity and Projects  (`30-git-identity-and-projects.md`)
- [x] 31: Watching GitHub and Binding  (`31-watching-github-and-binding.md`)
- [x] 32: Planner Workflow  (`32-planner-workflow.md`)
- [x] 33: Running an epic  (`33-running-an-epic.md`)
- [x] 34: `@mention` commands  (`34-mention-commands.md`)
- [x] R1: Milestone 1 review and hardening  (`R1-milestone-1-review-and-hardening.md`)
- [x] R2: Milestone 2 review and hardening  (`R2-milestone-2-review-and-hardening.md`)
- [x] R3: Milestone 4 review and hardening  (`R3-milestone-4-review-and-hardening.md`)
- [x] R4: Milestone 3 review and hardening  (`R4-milestone-3-review-and-hardening.md`)
- [x] R5: Final review  (`R5-final-review.md`)

## Notes for later tickets

- **34 (for R5, and for anyone touching the GitHub integration; read `docs/v2/api.md` → "`@mention` commands (ticket 34)" and ADR-0014 in full):**
  - **Where the code is.** `src/github/mention.ts` (the pure parser `parseMentionCommand`/`findMention`/`mentionsBot`, `MENTION_SYNTAX`, `repoSlugOf`, `workflowListText`, `mentionReplyText` for every refusal, `mentionRoutedText`, `MAX_MENTION_BODY_CHARS`), `src/github/event-source.ts` (`BindingGitHubEvent` | `MentionGitHubEvent` = `GitHubEvent`, `MentionSource`, `PollingEventSourceOptions.mentions`, `#pollMentions`, `#deliver`), `src/github/fake-event-source.ts` (`mentionEvent(fields)`, `githubEvent` overloaded for both kinds, `BindingEventFields`/`MentionEventFields`), `src/github/api.ts` (`createIssueComment` — the first POST of the client; `GitHubRequestOptions.body`; `issueUrlOf` exported), `src/github/watch.ts` (`githubWakeText(event: BindingGitHubEvent, …)`, `GITHUB_EVENT_KINDS: Record<BindingEventKind, …>`), `src/sessions/manager.ts` (`#mentionSources`, `#onMentionEvent` (the claim), `#handleMention`, `#routeMentionToAgent`, `#refuseMention`, `#refuseMentionRefusal`, `#replyToMention`, `#startMentionSession`, `#wakeBindingAgent`, `#mentionLaunches`, `derivedCommentEvent`, `sendHumanMessage(…, {origin})`), `src/sessions/human.ts` (`humanMessageText(text, origin)`), `src/projects/service.ts` (`replyToMentions`, `forRepository(owner, repo)`), `src/daemon/store.ts` (migration 26, `SCHEMA_VERSION` **26**: `projects.reply_to_mentions`, `human_messages.origin`, `mention_commands`, `claimMentionCommand`/`updateMentionCommand`/`getMentionCommand`/`listMentionCommands`), `src/schema.ts` (`Project.replyToMentions`, `Create/UpdateProjectRequest.replyToMentions`, `HumanMessageOrigin`, `HumanMessage.origin`), `web/src/api.ts` + `web/src/views/ProjectsView.tsx` (`project-reply-to-mentions`), `test/helpers/github.ts` (`FakeGitHub.comments`, `FakeGitHubRequest.body`, the fake's `POST /repos/<o>/<r>/issues/<n>/comments`).
  - **The event shape is honest: a mention is `MentionGitHubEvent`, not a `BindingGitHubEvent`.** A mention on an unbound issue has no `bindingId`/`sessionId`/`agent`; filling those in would be a lie, so `GitHubEvent` is a discriminated union and `#onGitHubEvent` narrows on `kind === "mention"` first (its first line). `test/github-polling.test.ts` gained a `cycleBinding()` wrapper (it filters out `mention` events and asserts there were none: a targets-only poller delivers none) — the assertions themselves are unchanged; `test/epic-factory.test.ts`'s 1200-character source pin on `#onGitHubEvent` still holds (the mention branch is ~70 characters; the offset is 883).
  - **Where mentions come from (the poller): a mention sweep after the Binding targets.** `PollingEventSourceOptions.mentions` returns a `MentionSource` per Project (repository, the login of the Project's Git identity, its token). For each identity token the poller reads the **notifications API** once (as before — notifications are per token) and, for a notification whose subject names a resource of a Project's repository, reads that resource's **comments** — the issue's or pull request's conversation (`listIssueComments`) **and, for a pull request, its inline review comments** (`listReviewComments`; one cursor covers both, the ids share one space) — and emits one `mention` event per comment that names the login, with `commentKind: "issue" | "review"`. A notification for a repository no Project names reads nothing (`/notifications` only). Mentions are polled even when there are **no Bindings at all** — that is the case that matters (an unbound issue). **The seed of a resource's first sweep is the sweep's own start** (`#mentionSince` = the clock at the first `#pollMentions`, i.e. the daemon's first poll cycle): a comment written before it is not a mention, a comment written since **is**, including the one whose `@mention` produced the notification (the first mention on a fresh issue). Do not go back to "seed the whole resource on first look": that drops the trigger mention, which the advisor's review caught (a fixture `issue-comments-mention-old.json` holds a mention from before the sweep and must stay silent). A mention written while the daemon was down is not a command after a restart (the notifications cursor is in memory, as ticket 31's is).
  - **A comment that names the bot has ONE delivery path — `#onGitHubEvent` skips the Binding `comment`/`review_comment` event whose body names the Project's bot handle (`#mentionHandleOf`, the same handle `#handleMention` reads — not the Session's own identity login), and the mention event delivers it.** On a bound resource, a mention from someone **not** on the Allowlist records the same `wait_wakes` row ticket 31 would have via `#wakeBindingAgent(binding, derivedCommentEvent(binding, event))`: kind `github_comment`, ref `comment:<commentId>` for a conversation comment and `review_comment:<commentId>` for an inline review comment, `githubWakeText`'s untrusted text (worded as an inline review comment for the latter), so ticket 31's untrusted rule is unchanged and nothing is delivered twice. A **trusted** mention on a bound resource is a `human_messages` row with `origin: "github"` (never a comment wake). Both kinds are covered by the sweep; the first version read only issue comments while skipping `review_comment` events too, so a mention in an inline review comment on a bound pull request was dropped by both paths — the advisor's review caught it and it is fixed and tested on both sides.
  - **The durable claim is the comment's id** (`mention_commands.comment_id` primary key, `claimMentionCommand` = `INSERT OR IGNORE`). It is taken **before** anything else, so one comment is handled once across a re-poll, a restart that replays an event file (`FileEventSource` re-reads from offset 0 — that is the e2e's restart proof) and the two readers of a bound resource's comment; it is also what makes a reply happen **at most once** (a comment can never be replied to twice, and a reply that fails is logged and not retried). Rows for ignored mentions are kept too (the record is the dedupe key).
  - **Two mentions of one unbound issue cannot start two Sessions:** `#mentionLaunches` (a `Set` of `<owner>/<repo>#<number>`) is added **synchronously** before `await this.launch(...)`, and the store's unique `bindings_resource` is the backstop. A second mention arriving while the first is launching is logged (`a Session is already being started for …`) and recorded `ignored` — no reply. After the launch the Session is bound through `Factory.createBinding(sessionId, agent, {github: "issue", ref: issueUrl})`; a Session whose Binding cannot be made is **aborted** (`await this.abort(sessionId)`) rather than left unattached. A refused launch leaves no Session, no Binding and no Sandbox (asserted: the sessions directory does not exist).
  - **The Session-level Binding's Agent key is the Workflow's first Slot** (`workflow.slots[0].id`): `worker` for `one-shot`, `planned-one-shot` and `epic-issue`; `orchestrator` for `multi-task`; `planner` for `planner`. That is the Agent a later mention on the issue is passed to. A mention on an issue an epic run owns finds the issue Binding and passes the message to `sa-N.worker` (`sendHumanMessage` accepts a nested key) — covered in `test/mention-factory.test.ts` with an Agent row + Binding fixture.
  - **The bot handle is the login of the Git identity the Project names** (`Project.identity`), case-insensitively; a Project with no identity has no handle (nothing of its repository is polled for mentions either — `#mentionSources` skips it). A comment that does not name that login, and the bot's own comment, are ignored in silence **and never replied to**.
  - **Which repository a mention belongs to:** `repoSlugOf(project.repo.url)` — `parseGitHubRepo` when the URL is a github.com one, else the **last two segments** of the URL's path or of a local path. That is what lets an e2e use a local HTTP remote `http://<hostIp>:<port>/example/project.git` as the Project's repository while the mention names `example/project` — **do not narrow it back to `parseGitHubRepo` alone**: the Project's repository has to be cloneable in the tests, and a real github.com URL cannot be cloned without contacting GitHub. Two Projects naming one repository make a mention there ambiguous → not a command (logged).
  - **`replyToMentions` (Project boolean, default false)** is the only new Project field; `replyToMentions` on a repository that is **not a Project** is impossible (no Project to read it from) and no reply is attempted there — asserted in the e2e with the setting **on**. Replies go through `GitHubApiClient.createIssueComment` with the Project identity's token per call. The e2e's evidence is the loopback fake API's recorded `POST` (`FakeGitHub.comments`, `FakeGitHubRequest.body`).
  - **`human_messages.origin`** (`"operator"` default, `"github"` for a routed mention) decides the message's heading: `## Message from the Operator` or `## Message from GitHub`. `HumanMessage` gained the required field (API shape + `web/src/api.ts`); no existing test deep-equalled a whole `HumanMessage`.
  - **For R5:** full details, the decisions list and the timings are in the "Decisions for human review" → **34** entry and the "34 acceptance demo" section. The suite is **789 tests** (761 + 28: `mention-parser` 8, `mention-polling` 5, `mention-factory` 14, `mention-e2e` 1). The green full run on the tree after the advisor's review (`43ba5c5`, which fixed the mention sweep's seed and the inline-review-comment delivery): **789/789 in 283.0 s** at load 0.2–0.4 (`TMPDIR=/dev/shm/tmp`, `--test-concurrency=2`, from an empty image store and clean afterwards: `podman images` / `podman ps -a` empty, no `pat-a-mat-*` temp dirs, no daemon left). Before the review, two consecutive green runs on `043346d` were 787/787 (285.0 s at load 0.6–1.4 and green at load 0.3–1.0). `cd v1 && npm test` 229; `node scripts/v2/smoke-run.mjs` exit 0 (~30 s at that load); `bash scripts/v2/check-glossary.sh` 375 files clean; `npm run typecheck` and `npx tsc --noEmit --noUnusedLocals` clean on both projects; the export scan shows nothing new unused (one export was removed: `GitHubEventKind`, which nothing imports since `githubWakeText` takes a `BindingGitHubEvent`). `/` had 29 GiB free and load was 0.1–1.4 during the runs — a quiet host, so R5 should expect the usual load-sensitive files to be the only risk. Nothing in the Out of Scope list was built: no GitHub App, no webhook, no merge, no stacked pull requests.
  - **Gotchas:** (1) a mention-started Session in an **in-process** Factory test clones the Project's repository (`launch` with no `source`) — give the Project a local bare repository (`makeBareRepo(path.join(dir, "remotes", "example"), "project.git")`), never a github.com URL: `spawnSync("git", …)` in `createSandbox` would try the network. (2) `assert.deepEqual(h.api.comments, [])` in a `node:test` file narrows the array to `never[]` for the rest of the test (`asserts actual is T`), so later `h.api.comments[0].body` is a type error — compare `.length` instead. (3) The Binding is created *after* `Factory.launch` returns: wait for `store.getBindingByResource(...)`, not only for the Session row. (4) `FileEventSource` re-reads its file from offset 0 on every daemon start, so a restarted daemon replays every line — that is the durable-idempotency test, and it also means a test that restarts a daemon with a fake event file must expect all its old events again (they are all refused as handled already). (5) A single-file `node --test test/mention-e2e.test.ts` run without the global setup builds and leaves `localhost/pat-a-mat/env:*` (and pulls `debian:stable-slim`) — `podman rmi` them before a full run. (6) `mentionsBot` is anchored on the login's characters, so `x@pat-a-mat-bot` and `@pat-a-mat-bot-2` are not mentions; `findMention` returns the index of the `@` (the parser reads from there). (7) The parser reads the **first** mention of the bot in a comment and the rest of the line when the instructions are unquoted (line breaks before the instructions are skipped) — `@bot one-shot\nAdd a test` is a command. (8) `#replyToMention` looks the Project up again by repository: a Project deleted between the mention arriving and the reply is a logged failure, not a throw.

- **R4 (read before R5, 34 and anything that touches the GitHub integration, `docs/v2/github-setup.md`, `docs/v2/smoke-test.md` or `scripts/v2/smoke-run.mjs`):**
  - **What R4 changed, commit by commit (branch `v2`, all `R4:`).** `481fde1` five seam fixes + their regression tests (`src/github/event-source.ts`, `src/github/watch.ts`, `src/sessions/manager.ts`, `test/helpers/github.ts`, `test/github-polling.test.ts`, `test/github-watch-factory.test.ts`, `test/epic-factory.test.ts`); `e44d686` the smoke run's multi-task wait (`scripts/v2/smoke-run.mjs`); `2ff26a8` the setup guide `docs/v2/github-setup.md`, `test/github-setup-guide.test.ts`, the README / smoke-test links and the glossary scan (`scripts/v2/check-glossary.sh`); `f0dc350` the stale M3 paragraphs of `docs/v2/api.md`; then the PROGRESS commits; and after the advisor's review `4f5171e`: the guide's §7 no longer prints a `pat-a-mat launch … --project` command (`--project` is not a launch option; an epic needs a Project, so the CLI cannot launch one — §7 gives the `POST /api/sessions` JSON + curl instead, and §9, the smoke-test doc, README and api.md say so), api.md's bundled-skill count is eight, `test/github-setup-guide.test.ts` gained a ninth test that every `pat-a-mat <command> … --<flag>` the guide prints has the command and every flag declared in `src/cli/spec.ts` (prose naming a missing flag in another code span is not attached; `--project` put back in §7 fails it), and the poller's state backstop now replaces a pending `closed` when the resource itself is merged (a merged pull whose timeline names only `closed` is one `merged` event; new poller test).
  - **The five seam fixes, each with a test that fails without it** (verified by stashing `src/` only and running the three files: 4 tests failed, the fifth — the poller's closed-before-merged — failed once the fixture's `closed` id was above the seeding cycle's `lastEventId`, which is the real case): (1) `#onGitHubEvent` returns at once when the Binding is not `open`, so a finished Binding ignores every later event: a merged Binding no longer becomes `closed` on a later `closed` event, and a comment arriving after the merge wakes nothing (the old code checked only `binding.state === next` for a state event and recorded wakes for any comment); (2) the poller replaces a pending `closed` with `merged` when a timeline lists `closed` with a lower id than `merged` (one `merged` event either way; previously two events); (3) `PollingEventSource` keeps the notifications `since` cursor **per identity token** (`#since` is a `Map`), so identity A's newer notification no longer hides identity B's older one (the old single `#since` silently skipped B's activity); (4) `#runOneSubagent` turns a failed Binding (GitHub 500/404 or a second Session taking the issue between validation and bind) into a **failed Subagent record** with the reason instead of a rejection that skipped `#childFinished` — a background epic batch previously left the orchestrator sleeping in `wait { for: ["child_finished"] }` with nothing to wake it; (5) `watchAcceptedText` no longer says "the Operator is notified when it is ready" for a draft (nothing raises `pr_ready` for a draft or re-observes the flag): it says no `pr_ready` notification is raised for a draft and to mark it ready with `gh pr ready <number>`.
  - **The smoke-run race.** `scripts/v2/smoke-run.mjs` polled the Session page until every Subagent node was `completed` and then read `data-integration` — but a Subagent's record is `completed` when its own Workflow accepts the work and the batch's Integration is a separate store write a moment later. Before evidence on the pre-R4 tree `b9a72d2`: `node scripts/v2/smoke-run.mjs` exited 1 in 32.5 s with `sa-3 should have integrated: {"count":1,"status":"completed","integration":"none"}` (the daemon log shows `Subagent sa-3 completed: sa-3 ok` then `integrated Checkpoint L0004`). After: the `until` condition requires every node completed **and** its Integration reported (`integration !== "none"`), and the assertions read that snapshot; exit 0 in 28.7 s at load 1.3–2.4 (and 32.8 s before the commits). No assertion was weakened and the cleanup is untouched.
  - **The setup guide and its guard.** `docs/v2/github-setup.md` (11 sections; the epic launch in §7 is the `POST /api/sessions` JSON + curl, with a paragraph saying why `pat-a-mat launch` cannot do it yet): what pat-a-mat does on GitHub and never does (no merge, no approval, no webhook, no GitHub App, no `@mention` yet); the bot account (separate, Write collaborator); the fine-grained token with a permission table whose every "what calls for it" cell is a REST path or `gh` command the code makes — Issues, Pull requests, Contents (read/write), Checks, Actions, Commit statuses, Metadata, and **Notifications** plus the **`dependencies/blocked_by`** rows marked **confirm in GitHub's UI** (their fine-grained permission names cannot be verified from this sandbox, and the guide says so); registering the identity (`#/identities` or `POST /api/git-identities`), its fields, `host` (`github.com`), `tokenSecret` (`GH_TOKEN`), rotation and deletion, the Environment image needing `git` + `gh`, and what the Session's execs carry; recommended branch protection (pull request required, review required, no bypass, only the human pushes to `main`, GitHub's Allow auto-merge off; the bot cannot approve its own pull request; the human approves and merges and what happens on the merge); a Project (`#/projects` or `POST /api/projects`, fields table, merge rules, the Allowlist: trusted vs `UNTRUSTED` fence and empty = trusts nobody today); launches (issue URL, planner, epic); how to verify without touching GitHub (setup step, fake API / fake `gh` / recorded fixtures / fake EventSource, the test files); what is not built yet; the error codes; a checklist. `test/github-setup-guide.test.ts` (9 tests, no Podman; one spawned daemon for the route check) parses the guide and checks: README + smoke-test link and the glossary scan; every `METHOD /api/...` it names answers from a fresh daemon (not "no API route", not 405); every `#/...` fragment and every kebab token / table test id is in `web/src`; the "Fields of a Project" and "Fields of a Git identity" tables equal the schemas' property sets and its three JSON examples pass `Value.Check` against `CreateGitIdentityRequest`, `CreateProjectRequest` and `LaunchSessionRequest`; every error code in its table exists in `src/` and the 25 codes the flows can return are in the table; every REST path and `gh` command it names is one `src/github/api.ts`, the bundled skill or a Workflow recipe makes (paths compared by normalised shape); every `pat-a-mat <command> … --<flag>` invocation it prints names a command of `src/cli/spec.ts` and flags that command declares; the permission rows exist and carry the two "confirm in GitHub's UI" notes; the environment variables and `.md` files it names exist.
  - **Docs corrected (R4's review findings).** `docs/v2/api.md`: the bundled `github` skill's file list (only five files, missing `watching.md`, `issue-sets.md`, `running-an-epic.md`); the Tombstone's `project` and `prLinks` still said "null today / [] for the same reason" (tickets 30 and 31 filled them); the notifications table's `session_blocked` row still named only the disk guard and "ticket 22 adds the token budget" (now the three blocking reasons); the dedupe-key list lacked `pr_ready:<sessionId>:<number>` and the token-budget/review-limit crossings; the inbox's `blocked:` bullet listed only `disk_guard` and a future "ticket 31 can add a waiting-for-human reason" (none exists); the polling section's `since` is per token and the merged/closed order; "Deliberately not here yet" now lists the CLI's missing `--project` and `--identity`. `scripts/v2/check-glossary.sh` gained `docs/v2/github-setup.md` and a word boundary on the avoided Agent-definition word's pattern — GitHub's own "Personal access tokens" matched it as a prefix (a false positive); the avoided word and its plural are still reported.
  - **What R4 deliberately did not change** (the gaps stay, listed in the M3 summary and its revisit list): no `@mention` command (ticket 34), no webhook `EventSource`, no GitHub App, no Dashboard epic field or Bindings page, no `--project`/`--identity` CLI flags, no draft→ready re-observation, no automatic refresh of a data directory's older bundled `planner.md` (the guide says to `POST /api/agent-definitions/planner/reset`), no write through the GitHub API client (the planner still creates issues with `gh`), and no merge path of any kind.
  - **For 34 (`@mention` commands).** Read `src/github/event-source.ts`: the poller only polls `Binding`s (`#watchTargets` → `listOpenBindings`), while a mention on an **unbound** issue has no Binding at all, so 34 needs its own source of mention observations (the notifications API's issue subjects or a Projects × repo watch) and an allowlist check (`isAllowlisted`) before anything is created; for a mention on a **bound** issue or pull request the event already arrives as a comment wake (`#onGitHubEvent`), so 34 routes that one through the Binding's `agent`. Route a mention on an issue an epic run owns: `getBindingByResource(host, owner, repo, "issue", number)` → `binding.agent` (`sa-N.worker`), then `factory.sendHumanMessage(sessionId, "sa-N.worker", text)` (a nested Agent key is accepted). Start a Session bound to its issue with `factory.createBinding(sessionId, agent, { github: "issue", ref })` so the unique keys hold. The Project's Allowlist is already read per event (`#onGitHubEvent`) and an empty Allowlist trusts nobody; "users not allowlisted / repos without a Project are ignored as commands" is 34's rule to enforce.
  - **For R5.** The full suite is 761 tests (747 + 4+1 seam/poller tests + 9 guide tests); R4's first two full runs were green (759/759: 286.7 s at load 0.45→1.52 on `f0dc350` and 486.9 s at load 2.4–3.7 on `31687b2`, `TMPDIR=/dev/shm/tmp`, `--test-concurrency=2`, empty image store, clean afterwards); after the advisor's follow-up (761 tests) a full run at load 7.8–12.6 was **759/761** in 12m25s with only the two pre-existing load-sensitive tests (`multi-task-e2e`'s read-only orchestrator reporting `could not write hack.txt: exit code 1` instead of `/Read-only file system/`, and `provider-limits`' queued wait timing out at 120 s) — both files 15/15 green alone in 4m09s at load 5.4–9.3. The other pre-existing load-sensitive tests (parallel-tools-e2e spans, parallel-subagents-e2e, jobs-e2e, session-e2e's 240 s wait, secrets-e2e, sandbox-sources-api, usage-recovery, multi-task-conflict) did not fire in the two quiet full runs; re-run a failing file alone at low load before concluding anything (as above for the two that did fire under load 8–12). `scripts/v2/check-glossary.sh` now prints 361 files (the guide is included). `node scripts/v2/smoke-run.mjs` is ~29 s on a quiet host (1m15s at load 2 on the submitted tree `8a8cfd1`, exit 0). A fourth full run on `8a8cfd1` (761 tests, load 2.1–8.0) took 12m32s and was **760/761**: the one failure was `parallel-subagents-e2e`'s "sa-2's reviewer accepted before sa-1's" (the documented `delayMs` flake) and that file ran 4/4 green alone in 2m20s at load 1.8–2.2.
  - **Gotchas.** (1) `test/github-setup-guide.test.ts` reads the guide's Markdown: a heading is a `#` line **outside a fenced block**; inline code wraps across lines; the tables must keep the `| Field | Test id | ... |` header for the test-id checks and the exact heading texts "Fields of a Project", "Fields of a Git identity", "4. Register the Git identity", "6. Configure a Project", "7. Launch on the Project", "3. Create the fine-grained token", "10. Error codes you may see". (2) The JSON blocks in sections 4, 6 and 7 must stay valid against the three request schemas (e.g. a Project example's `identity` must be a slug, `launch` needs a `prompt`). (3) The guide names GitHub's "Personal access tokens" UI path: the avoided Agent-definition word's glossary pattern is word-bounded for that reason — do not remove the `\b`. (4) `test/helpers/github.ts`'s `FakeGitHub.errors` (`"GET /repos/example/project/issues/3" → 500`) is how a test makes one GitHub call fail while the rest of the fake keeps answering; it is checked after auth. (5) A test that wants to observe a *live* Session after a merge must keep its scripted Agent waiting (a second `wait`) — a worker that submits after the merged wake completes the Session, and a terminal Session's events are ignored before the finish guard is even reached. (6) The smoke run's multi-task wait reads `data-integration`, which stays `none` until the batch is over — poll for the value the assertion reads, not for `data-status`.
- **33 (for 34, R4, R5, 14, 16, 11; read `docs/v2/api.md` → "Running an epic (ticket 33)" and `docs/v2/workflows.md` → "The epic run, annotated (ticket 33)" in full):**
  - **Where the code is.** `src/epic/graph.ts` (`parseEpicLabel`, `epicLabelOf`, `buildEpic`, `epicIssueOf`, `epicWaves`, `canNeverStart`, `EPIC_LABEL`, `EPIC_LABEL_PREFIX`), `src/workflows/epic-issue.ts` (the `epic-issue` Workflow: `EPIC_ISSUE_WORKFLOW`, `EPIC_ISSUE_CONTROL_TOOLS` — `submit_result`, `accept_result`, `request_result_changes`, `finish_issue` — `issueBranchName`, `issueTaskMessage`, `issueChangesRequestedMessage`, `issueReviewerMessage`, `issuePullRequestMessage`, `issueBranchOfPrompt`, `MAX_ISSUE_ROUNDS` 25), `src/workflows/epic-start.ts` (`START_ISSUES` = `start_issues`, `MAX_ISSUES_PER_START` 8, `parseIssueStarts`, `startIssuesTool`, `issueWorkerBrief`, `issueStartRequests`, `epicOpeningSection`, `issuesStartedMessage`), `src/workflows/multi-task.ts` (epic mode: `start_issues` legal in `orchestrator_working` beside `propose_subagent` and `submit_result`; `MultiTaskData.spawnedIssues` and `issueWorkers`; the `issues-started` opening; `orchestratorTaskMessage(prompt, writes, epic)`), `src/workflows/types.ts` (`EpicHost` — `graph()`, `validateStart(params)`, `bindingOf(slot, kind)` — `WorkflowBinding`, `WorkflowHost.epic`, `SubagentRequest.binding`), `src/github/api.ts` (`listIssues`, `listBlockedBy`, `parseGitHubRepo`, the shared `issueOf`/`issueListOf` parsers), `src/sessions/manager.ts` (`#readEpic` in `launch`; `#epicHost`, `#validateIssueStart`, the issue Binding in `#runOneSubagent`, `toWorkflowBinding`; `getBindingForAgent(sessionId, agent, kind)` in `#bindResource`), `src/daemon/store.ts` (migration **25**, `SCHEMA_VERSION` **25**: `sessions.epic` + `bindings_agent` widened to `(session_id, agent, kind)`; `listBindingsForAgent`), `src/notifications/content.ts` (`finish_issue` in `ACCEPTED_RESULT_TOOLS`), `src/skills/bundled/github/running-an-epic.md` + `SKILL.md`, `src/cli/spec.ts` + `src/cli/commands.ts` (`launch --epic <slug>`), `web/src/format.ts` (the three new statuses).
  - **The shape for 34 and R4.** `Session.epic` is `{ slug, label, owner, repo, issues: [{ number, title, url, author, labels, body, blockedBy[], externalBlockers[], inCycle }] }` (required, `null` when not an epic run). **An Agent holds one Binding per kind** (`bindings_agent` is `(session_id, agent, kind)`): an epic's issue worker holds an **issue** Binding (created by the Factory at Subagent spawn, agent key `<subagentId>.worker`) and a **pr** Binding (created by its own `watch`). `bindings_resource` is unchanged (at most one Agent per pull request or issue, across every Session). `getBindingForAgent(sessionId, agent, kind)` replaced the 2-argument form — 34's mention routing should call `getBindingByResource`/`listBindings` and read `binding.agent`; for an issue an epic run owns, that agent is the issue worker.
  - **For 14.** `Session.epic` is one JSON column: a few kB (issue bodies included, up to GitHub's limit each), nothing on disk, cascades with the Session row, kept by `archive`. An epic's issue workers never integrate, so their Checkpoints stay **unreferenced Layers** until the Session's `flatten` (which keeps only the stack) — a Session still running at an archive/delete loses them with the store, as usual. `unreferenced Layer` cleanup is `flatten`'s and `discardOverlay`'s job today.
  - **For 16 (CLI).** `pat-a-mat launch --epic <slug>` (one `CliOption` + one line in `runLaunch`); codes to print: `invalid_request`, `identity_required`, `epic_not_found`, `github_api_error`; `--json` prints `Session.epic` with no CLI change. `epic-issue` is a launchable Workflow name now (`WORKFLOW_NAMES`), so `--workflow epic-issue` works with no CLI change.
  - **For 11/R4 (Dashboard).** No new page, no new test ids: the launch form has **no** epic field and the Session page has **no** epic panel (listed under "Deliberately not here yet" in `api.md`). `progressLabel`/`reviewSummary` have cases for `issue_working`, `issue_reviewing`, `issue_pull_request`; a Subagent of an epic shows in the task tree as workflow `epic-issue` with its own states.
  - **Gotchas (all found the hard way).**
    1. **A background batch wakes the parent only when the whole batch is over** (ticket 25: `#startSubagents` runs `#runSubagents(requests)` and calls `#childFinished` for every outcome after `Promise.allSettled`). An epic must go on the moment **one** blocker's pull request is merged, so `start_issues { wait: false }` calls `host.startSubagents([request])` **once per issue** — one background batch each. Do not "optimise" that into one batch.
    2. **A `wait` whose `for` omits the event kind does not wake.** The orchestrator's `wait` must name `child_finished` (and `human_message` if the Operator should be able to steer it while it waits); a human message to a sleeping orchestrator whose wait names only `child_finished` sits as a pending row until the next turn boundary — which never comes. The epic's opening and `issuesStartedMessage` both say `{ "for": ["child_finished", "human_message"] }`.
    3. **Two parallel issue workers must not integrate.** Their Overlays change the same `.git` bookkeeping files (`.git/index`, `.git/logs/HEAD`, `.git/HEAD`, `.git/COMMIT_EDITMSG`), which Integration treats as content: with both Checkpoints integrated the second is a Conflict on those paths. `epic-issue` therefore never calls `host.integrate`, and a Subagent's `integration` is `none`. Note `#runOneSubagent`'s `integrationLost` replay therefore replays a **completed** epic child once on every recovery (no model call; transcripts answer the phases) — harmless, and the reason the log shows it.
    4. **The fake `gh`'s `pr create` number comes from the `--head` branch** (the digits it ends in, else 1), in `example/repo`: three issue workers sit in three Containers with three separate `.gh-invocations` recordings, so a counter beside the recording cannot be repo-wide. `issue/<n>` → `pull/<n>`; `feature/t30` still answers `pull/1`. The host reads the number back from the recording's `OUT` line.
    5. **The fake GitHub API's issues list answers the repository's pull requests too** (as real GitHub does: an issue list holds PRs, with a `pull_request` field) — `issueListOf` leaves them out. `FakeIssue.blockedBy` is what `…/dependencies/blocked_by` answers with (the blocker issues themselves).
    6. **An in-process Factory test of an epic needs the loopback fake API** (`startFakeGitHub`) and an identity: the launch reads the epic over `fetch` (async, so it works in-process), and the workers' `watch`/issue Bindings read the pulls/issues. `fakeRuntime.create` may throw: every scripted turn is a control tool.
    7. **A Session that completes while an issue worker still waits for its merge** stops the background Subagents with it; their records keep the state they were in (`issue_pull_request`) and their pull requests and Bindings stay open (a terminal Session is never woken again). Asserted in `test/epic-factory.test.ts`; documented as the completion rule.
    8. **The e2e's parallelism evidence** is R3's technique: each worker blocks in `bash` on `/scratch/release` (timeout 600 s) and the test creates both release files only after it has seen both Subagent records live **and** both Containers in one `podman ps`; a terminal Session or a failed child fails the poll at once. The trace spans of the two workers are given an 8 000 ms `delayMs` so `maxInFlight >= 2` is not a tight race (both children are started in the same transition, so their requests begin within a second of each other when the host is not stalled). The e2e took 42 s of its own (~293 s with the global setup's image builds on a cold store) at load ~1.5.
    9. **A blocker's `closed` event** (closed without merging) ends its worker's Binding as `closed`; `finish_issue` accepts `closed` (the worker reports it), and `start_issues` then refuses the dependent issue with "closed without being merged". The Session can still complete with the other issues' pull requests.
    10. **`.git`-less `bindings_agent` migration**: the migration drops and recreates the unique index; a data directory created by ticket 31 keeps its rows (no table rebuild needed).
  - **Timings and the host.** 747 tests (726 + 21). The host was shared and contended all session (load 1.5–16, spikes to 14–16 during the long runs). Full `--test-concurrency=2` runs with `TMPDIR=/dev/shm/tmp`, each from an empty image store: **one fully green run — 747/747 in 646.6 s** on the committed tree at load 4.3→1.6 (the teardown left the image store empty); and four earlier runs, **746/747** three times and **742/747** once, every failure a pre-existing load-sensitive test in another file, each green alone at low load: `test/secrets-e2e.test.ts` (one test, 4/4 green alone in 85 s), `test/session-e2e.test.ts` (its 240 s wait, green alone before), `test/provider-limits.test.ts` (the queued wait, 10/10 green alone in 74 s), `test/multi-task-conflict.test.ts` (the Conflict test: green alone in 49 s and twice concurrently in 15 s each), `test/jobs-e2e.test.ts` (two tests, 8/8 green alone in 340 s at load 9), `test/parallel-subagents-e2e.test.ts` ("sa-2's reviewer accepted before sa-1's"), `test/usage-recovery.test.ts` and the cache-view crash recovery (both 120 s waits). **Nothing in this ticket's code path failed in any run**: the four new files (`epic-graph` 0.1 s, `epic-issue-workflow` 0.1 s, `epic-factory` 2.6 s, `epic-e2e` 42–64 s of its own) passed in every full run, one of them at load 14.6. `cd v1 && npm test` 229; `node scripts/v2/smoke-run.mjs` exit 0 (twice, ~90 s each, clean afterwards); `bash scripts/v2/check-glossary.sh` 359 files clean; `npx tsc --noEmit --noUnusedLocals` clean on both projects; `podman ps -a` / `podman images` empty and no `pat-a-mat-*` temp directory left after every run.
  - **Tests added (21; suite 747 = 726 + 21):** `test/epic-graph.test.ts` (6, no Podman), `test/epic-issue-workflow.test.ts` (6, the `epic-issue` state machine on the engine with a fake host + `start_issues`'s parser and the epic's messages), `test/epic-factory.test.ts` (8, in-process Factory + fake Container runtime + loopback fake API + `FakeEventSource`), `test/epic-e2e.test.ts` (1, real daemon + rootless Podman + git HTTP remote + fake `gh` + loopback fake API + file `EventSource`). Additive fixture edits: `test/usage-cost.test.ts` + `test/jobs-unit.test.ts` (`SCHEMA_VERSION` 25), `test/events-hub.test.ts` (`sessionOf` gained `epic: null`), `test/github-unit.test.ts` (the bundled skill folder grew `running-an-epic.md`, plus the fake `gh`'s `pr create` numbering), `test/github-watch-factory.test.ts` ("an Agent holds one Binding" became "one Binding per kind": an issue Binding now sits beside the pull request Binding, a **second** pull request and a **second** issue are refused; the harness serves a second issue #13), `test/agent-definitions.test.ts` (`GET /api/workflows` gained `epic-issue`), `test/cli.test.ts` (`WORKFLOW_NAMES` + `--epic` needs a value), `test/cli-e2e.test.ts` (`--epic` reaches the daemon and is refused on one-shot), `test/dashboard-planned.test.ts` (the Workflow select lists `epic-issue`), `test/multi-task.test.ts` (the orchestrator's legal tools gained `start_issues`), and the fake `WorkflowHost`s in seven test files gained `epic: { graph: () => null, validateStart: () => null, bindingOf: () => null }` (`test/multi-task.test.ts` ×2, `test/parallel-subagents.test.ts`, `test/planned-one-shot.test.ts`, `test/planner-workflow.test.ts`, `test/tree-limits.test.ts`, `test/workflow-author-api.test.ts` ×2, `test/workflow-engine.test.ts`). **No assertion was weakened.**
- **32 (for 33, R4, 34, R5, 14, 16, 11; read `docs/v2/api.md` → "The planner Workflow (ticket 32)" and `docs/v2/workflows.md` → "The planner flow, annotated (ticket 32)" in full):**
  - **Where the code is.** `src/workflows/planner.ts` (`PLANNER_WORKFLOW`, `PLANNER_DEFINITION`, `PLANNER_CONTROL_TOOLS` — `begin_issue_set`, `add_issues`, `submit_issue_set`, `approve_issue_set`, `request_issue_changes`, `issues_created` — `MAX_ISSUE_ROUNDS` 25, the opening messages `issueSetTaskMessage` / `issueSetCollectingMessage` / `issueSetChangesRequestedMessage` / `reviewerIssueSetMessage` / `issueCreationMessage`, `PlannerData`), `src/workflows/issue-set.ts` (the model: `MAX_ISSUES` 20, `EPIC_LABEL`, `epicLabelsFor`, `labelsOf`, `newIssueSet`, `checkNewIssues`, `dependencyOrder`, `renderIssueSet`, `renderIssueBody`, `recipeSteps`, `createIssueCommand`, `linkBlockersCommands`, `shellQuote`, `ISSUE_BODY_DELIMITER`), `src/workflows/registry.ts` (`BUILTIN_WORKFLOWS` += `PLANNER_DEFINITION`), `src/workflows/types.ts` (`WorkflowHost.saveIssueSet`), `src/schema.ts` (`WorkflowName` += `planner`; `SessionStatus` += `planner_planning`, `reviewer_issue_review`, `planner_creating`; `TranscriptPurpose` += `issues`, `issue-review`, `issue-creation`; `IssueSet`, `IssueSetIssue`, `IssueCreated`, `IssueSetStatus`, `IssueId`, `IssueSetEpicSlug`; `Session.issueSet`), `src/daemon/store.ts` (migration **24**, `SCHEMA_VERSION` **24**, `sessions.issue_set`, `setSessionIssueSet`, and **`SESSION_COLUMNS` gained `issue_set`**), `src/sessions/manager.ts` (`saveIssueSet` in `#workflowHost`; the launch's `400 identity_required`), `src/agents/bundled.ts` (the bundled `planner` definition now allows `bash`; `PLANNER_BODY`), `src/skills/bundled/github/issue-sets.md` + `SKILL.md`, `web/src/{api.ts,format.ts}`, `web/src/views/IssueSetView.tsx`, `web/src/views/SessionView.tsx` (the Issue set section).
  - **For 33 (running an epic).** The issue set of a planner Session is `Session.issueSet` (version, status, epic slug, title, summary, issues with `id/title/description/acceptanceCriteria/labels/dependsOn/created.number`); the issues themselves are on GitHub, labelled `epic` and `epic/<epic>`, and the edges are GitHub's **native** `blocked_by` dependencies. `GitHubApiClient` still has **no** `listIssues`/`listBlockedBy` — 33 adds them (`GET /repos/{o}/{r}/issues?labels=epic/<slug>&state=open` and `GET /repos/{o}/{r}/issues/{n}/dependencies/blocked_by`) and extends `startFakeGitHub` with those two paths (ticket 32's e2e never calls the REST API; `startFakeGitHub` has no POST handling yet). `Project.allowlist`, `Project.repo`, `Project.identity` are unchanged.
  - **For 14.** The issue set is one JSON column on the Session (`sessions.issue_set`, a few kB): nothing on disk, cascades with the Session row, kept by `archive`.
  - **For 16 (CLI).** `--workflow planner` works with **no CLI change** (`WORKFLOW_NAMES` grew); `--json` prints the Session's `issueSet`. New error code to print: `identity_required` (400 on a planner launch with no Git identity). No flags for the epic or the labels: the goal is the `prompt`.
  - **For 11/R4 (Dashboard).** The Session page gained an **Issue set** section beside the Plan: test ids `issue-sets`, `issue-sets-empty`, `issue-set` (`data-issue-set-status`, `data-issue-set-version`), `issue-set-title`, `issue-set-status`, `issue-set-version`, `issue-set-progress` ("2 issues, 2 created"), `issue-set-labels` ("Epic labels: epic, epic/m3-github"), `issue-set-summary`, `issue-set-issues`, `issue-set-issues-empty`, `issue-set-issue` (`data-issue-id`, `data-created-number`), `issue-set-issue-id`, `issue-set-issue-title`, `issue-set-issue-number` ("#2"), `issue-set-issue-description`, `issue-set-issue-criteria`, `issue-set-issue-criterion`, `issue-set-issue-labels`, `issue-set-issue-blocked-by` ("Blocked by: i1"). `progressLabel`/`reviewSummary` have the three new statuses; the launch form's Workflow select lists `planner` (that pin in `test/dashboard-planned.test.ts` was adapted).
  - **Gotchas.** (1) The bundled `planner` definition was **changed** (allowedTools += `bash`), but definitions are seeded only when the file is missing — an Operator whose data dir predates ticket 32 keeps the old `planner.md` and the planner cannot run `gh`; `POST /api/agent-definitions/planner/reset` fixes it (the bundled *skill* refreshes itself by content hash; a definition does not). (2) A planner Slot is `read-only`, so its Container mounts `/sandbox` read-only; `gh` writes only under `$HOME=/scratch`, and `git -C /sandbox remote get-url origin` works inside (the files are root's in the Container's userns). (3) The fake `gh` (`test/helpers/github.ts`) now answers `repo view` (`example/project`, or `GH_FAKE_REPO`), `label create`, `issue create` (numbers from 1 with a counter file `${rec}.issues` **beside the recording**) and `api repos/.../issues/<n> --jq .id` (`100000 + n`), and its recording gained `OUT <first line printed>` and `IN <base64 of the body read from stdin>` (`parseGhRecording` → `out`, `stdinBody`). `base64` comes from coreutils in the git-base image. (4) An in-process planner test needs an identity (`factory.gitIdentities.create({login, token})`) and `source: {kind: "empty"}` (a Project's repo URL would make the launch clone); control-tool-only turns start no Container, so a fake `ContainerRuntime.create` may throw. (5) `store.getSession(id).issueSet` reads null if `issue_set` is missing from the `SESSION_COLUMNS` select list — that happened and cost a debugging round. (6) Saving the set and writing the status are two store writes, so a change listener sees `planner_planning/in_review` before `reviewer_issue_review/in_review`; `test/planner-factory.test.ts` collapses consecutive duplicate snapshots. (7) To prove "nothing was created before the approval" in an e2e, park the planner in a blocking `bash` call in `planner_creating` and read the recording and the fake API's request log there (`test/planner-e2e.test.ts` does); the creation opening is where the `gh` recipe is, so a transcript assertion can also show it arrived only after the approval.
  - **Tests added (17; suite 726 = 709 + 17):** `test/planner-workflow.test.ts` (13, fake host), `test/planner-factory.test.ts` (2, real Factory + fake Container runtime), `test/planner-e2e.test.ts` (1, real daemon + rootless Podman + the fake-`gh` Environment + the git HTTP remote; ~2 s of its own, ~18 s with the global setup), `test/dashboard-issue-set.test.ts` (1, Playwright, seeded Session). Additive fixture edits: `test/agent-definitions.test.ts` (`GET /api/workflows` grew the planner entry; the bundled planner allows `bash`), `test/cli.test.ts` (`WORKFLOW_NAMES`), `test/usage-cost.test.ts` + `test/jobs-unit.test.ts` (`SCHEMA_VERSION` 24), `test/github-unit.test.ts` (bundled skill folder grew `issue-sets.md`, plus the fake `gh`'s issue-set answers), `test/dashboard-planned.test.ts` (the Workflow select lists `planner`), `test/events-hub.test.ts` (`sessionOf` gained `issueSet: null`), and the fake `WorkflowHost`s in six test files gained `saveIssueSet: async () => {}` (`test/multi-task.test.ts` ×2, `test/parallel-subagents.test.ts`, `test/planned-one-shot.test.ts`, `test/tree-limits.test.ts`, `test/workflow-author-api.test.ts` ×2, `test/workflow-engine.test.ts`). **No assertion was weakened.** `docs/v2/workflows.md` gained `host.saveIssueSet` (the Effects table row the authoring test requires) and the annotated planner flow.
  - **Timings and the host:** 726 tests. Full runs with `TMPDIR=/dev/shm/tmp`: **726/726 in 279.6 s** on the committed tree at load 0.2–2.3 (from an empty image store). Two earlier runs at load 4–9 (598 s and 1107 s) were 725/726, each with one **pre-existing load-sensitive 240 s wait** in another file (`test/session-e2e.test.ts`, green alone in 207 s; `test/jobs-e2e.test.ts`'s "the idle grace period does not stop a paused Session's Container with a live Job", green alone in 7 s) — nothing in this ticket's code path was involved. New files' own wall time: `planner-workflow` 0.1 s, `planner-factory` 0.4 s, `planner-e2e` ~2 s (18 s with the global setup), `dashboard-issue-set` 0.6 s. `cd v1 && npm test` 229; `node scripts/v2/smoke-run.mjs` exit 0 (~90 s); `bash scripts/v2/check-glossary.sh` 351 files clean; `--noUnusedLocals` (both projects) and the export scan clean; `podman ps -a` / `podman images` empty after every run, no `pat-a-mat-*` temp directories left.
- **31 (for 32, 33, 34, 14, 16, 11, R4/R5; read `docs/v2/api.md` → "Watching GitHub and the Binding (ticket 31)" in full):**
  - **Where the code is.** `src/github/api.ts` (the client grew `getPull`, `listNotifications`, `listIssueComments`, `listReviewComments`, `listReviews`, `listIssueEvents`, `listCheckRuns`, `pullUrlOf`, `parseWatchReference`; `GitHubRateLimit` + `GitHubApiClient.rateLimit()` + `GitHubApiError.rateLimit`, read from `x-ratelimit-*`/`retry-after`), `src/github/event-source.ts` (`EventSource`, `GitHubEvent`, `WatchTarget`, `PollingEventSource`, `rateLimitBackoffMs`, `adaptiveDelayMs`, `POLL_INTERVAL_MS` = 60 s, `MIN_POLL_INTERVAL_MS` = 1 s, `RATE_LIMIT_MARGIN_MS` = 1 s, `MAX_BACKOFF_MS`), `src/github/fake-event-source.ts` (`FakeEventSource`, `FileEventSource`, `githubEvent`, `EVENT_SOURCE_ENV` = `PAT_A_MAT_EVENT_SOURCE`, `eventSourceFromEnv`), `src/github/watch.ts` (`WATCH_TOOL_NAME`, `GITHUB_EVENT_KINDS`, `GITHUB_WAIT_EVENT_KINDS`, `isAllowlisted`, `waitKindOfEvent`, `watchAcceptedText`, `githubWakeText`, `MAX_WAKE_BODY_CHARS`), `src/sessions/watch.ts` (`watchControlTool()`), `src/sessions/control-tools.ts` (`ControlToolSpec.subscribe`, `BindControlToolsOptions.prepareSubscribe`, which may be async), `src/sessions/bus.ts` (`WAIT_EVENT_KINDS` += `github_comment`, `github_review`, `github_ci`, `github_state`), `src/sessions/wait.ts` (`kindWords`, the tool description), `src/sessions/environment-prompt.ts` (`waitingSection()` now names `watch`, the four kinds and the untrusted rule), `src/sessions/manager.ts` (`#bindResource`/`#bindWatch`/`createBinding`/`bindings`, `#onGitHubEvent`, `#observeBinding`, `#raisePrReady`, `#watchTargets`, `#tokenForTarget`, `toBinding`/`newBindingId`, `prepareSubscribe` in `#openAgent`, `prLinks` in `deleteSession`, `options.eventSource ?? eventSourceFromEnv(env) ?? new PollingEventSource(...)` in the constructor, `await this.#eventSource.stop()` in `close()`), `src/daemon/store.ts` (migration 23, `SCHEMA_VERSION` **23**, `createBinding`/`getBinding`/`getBindingByResource`/`getBindingForAgent`/`listBindings`/`listOpenBindings`/`updateBinding`), `src/schema.ts` (`Binding`, `BindingKind`, `BindingState`, `BindingListResponse`, `CreateBindingRequest`), `src/daemon/server.ts` (`GET`/`POST /api/bindings`, `DaemonOptions.eventSource`), `src/notifications/{content,service}.ts` (`NotificationSubject.prLinks`, `MAX_PR_LINKS`, the email's **Pull requests** section), `web/src/browser-notifications.ts` (`pr_ready` in `BROWSER_NOTIFIED_KINDS`), `src/skills/bundled/github/watching.md` + `SKILL.md`.
  - **The seam for 32/33/34.** Add methods to `GitHubApiClient` (it takes the token per call: `factory.gitIdentities.resolve(id).token`), and extend `startFakeGitHub` in `test/helpers/github.ts` (`pulls` and owner/repo-aware `issues` exist now; `queries` records query strings; add POST handling there rather than a second fake). `test/helpers/github.ts` also has `recordedGitHub(handler)` + `githubFixture(name)` + `recorded(body)` for driving any GitHub call against **recorded API responses** in `test/fixtures/github/` with no socket. For an e2e with GitHub events use `PAT_A_MAT_EVENT_SOURCE=fake:<path>` (one JSON `GitHubEvent` per line) or, in-process, `FactoryOptions.eventSource: new FakeEventSource()`.
  - **`watch` is a Control tool with `subscribe: true` and `alwaysLegal: true`.** It is legal in every state for every Role, must be the only tool call in its turn, hands nothing over, changes nothing of the Workflow's state and **does not end the turn** (the Agent gets the result back and goes on, normally with `wait`). A Workflow never declares it and its `validate`/`transition` never see it. **Do not add `watch` or `wait` to a Workflow's `legal` list** (handoff counting would count them).
  - **The Binding rules live in the database.** `bindings` has two unique indexes: `(host, owner, repo, kind, number)` — at most one Agent per pull request **and per issue** (GLOSSARY: "the single pull request or issue it is responsible for") — and `(sessionId, agent)` — one Binding per Agent. A second Binding is refused as a `Correction:` by the tool and `409 already_bound` (`409 agent_already_bound` when the Agent holds another binding) by `POST /api/bindings`. The rows cascade with the Session, so a deleted Session frees its pull request; `archive` keeps them. `#bindResource(sessionId, agent, {github, ref})` is the one code path both the tool and the route call.
  - **"Finishes when merged or closed" is a wake, not a forced status.** A `merged`/`closed` event sets the Binding's `state` + `finishedAt` **first**, then wakes the Agent with a message saying the Binding is finished and to submit its result now; the Agent's result and the Session's status then follow its Workflow as usual. The Factory never forces a terminal status, and an Agent that ignores the message is not killed — it simply has no more events to wait for. A finished Binding is not polled (`listOpenBindings`) and ignores later events.
  - **Wakes are durable and never lost.** `#onGitHubEvent` creates a `wait_wakes` row (kind = the bus kind, `ref` = the event's own id: `comment:1002`, `review_comment:2001`, `review:3001`, `ci:<sha>:completed:failure`, `merged`, `closed`) **and** publishes on the bus; the Agent is woken only if its `wait` names that kind, and otherwise the row is delivered at its next turn boundary (`#boundaryStep`, purpose `wait-wake`). `#recordWake` returns null for the GitHub kinds (already recorded). An event's actor equal to the Session identity's login is ignored (the bot's own comments). A Session that is terminal/archived still gets its Binding state updated but no wake.
  - **The trust rule is the Factory's, from the Session's Project's Allowlist** (`Project.allowlist`, case-insensitive; empty = trusts nobody). Allowlisted: "on the Allowlist … a trusted message: act on it as you would on a message from the Operator". Not allowlisted: the header ends `— UNTRUSTED`, the text is fenced `--- begin untrusted comment (author: X) ---` and the message says the Agent "may only reply to it or report it" plus what it must not do. Both texts are built by `githubWakeText` (unit-testable) and pass the Secret redactor. 34 must reuse `isAllowlisted`/`githubWakeText` for `@mention` commands rather than writing a second rule.
  - **`pr_ready`** is raised when the Watch/Binding **observes** the pull request open and not a draft (`watch`, and the poller's `observe` callback), with dedupe key `pr_ready:<sessionId>:<number>`, `lookUpResult: true` and a message naming the URL and title. A draft raises nothing. A draft that later becomes ready is **not** re-observed on an existing Binding (the poller's `observe` seam is where 34/R4 would add it).
  - **`prLinks` are filled now (ticket 14/15's placeholders):** `NotificationService.raise` reads the Session's pull request Bindings and puts them in every Session notification's email (a **Pull requests** section, `MAX_PR_LINKS` = 20), and `deleteSession` writes them to the Tombstone (`prLinks`, all `pr` Bindings' URLs, open or finished). `pr_ready` is in `BROWSER_NOTIFIED_KINDS`.
  - **For 14:** `bindings` rows cascade with the Session (`delete`/`purge`); `archive` keeps them; nothing on disk; `delete` now fills the Tombstone's `prLinks` from them.
  - **For 16 (CLI):** `GET /api/bindings[?sessionId=]`, `POST /api/bindings` (`{sessionId, agent, github, ref}` → 201/200). Codes to print: `already_bound`, `agent_already_bound`, `identity_required`, `invalid_reference`, `binding_not_found`, `github_api_error`, `invalid_request`. `--json` on a Session does **not** include Bindings (the Session shape did not grow); a `pat-a-mat bindings` command would call `GET /api/bindings`. No CLI flag yet.
  - **For 11/R4 (Dashboard):** no Dashboard page and no live event kind: `GET /api/bindings` is the read. `pr_ready` now reaches `web/src/browser-notifications.ts`. `session-*` test ids unchanged.
  - **For 33/34:** an epic's dependency graph needs `listIssueEvents`/`listIssueComments` (there) and `createIssue`/`addLabels` (not there yet, ticket 32). A `@mention` that starts a Session bound to an issue should create its Binding through `Factory.createBinding(sessionId, agent, {github: "issue", ref})` (or the tool) so the unique key still holds.
  - **Gotchas:** (1) `estimateMessagesTokens` counts the system prompt, which now includes `watch`'s declaration and one more `## Waiting` paragraph (~+300 tokens): `test/compaction-threshold-summary-factory.test.ts`'s "below X%" fixture was **over the 99 % mark** until its padding went from 5 700 to 4 300 characters (bounds unchanged) — any prompt growth can move a tightly tuned token test. (2) An in-process daemon **cannot** clone from a git HTTP server running in the same test process: `src/sandbox/sources.ts` clones with `spawnSync`, which blocks the test's event loop (the clone times out at 60 s). Use `startDaemonProcess` for anything that clones over HTTP (that is why the e2e drives the fake `EventSource` through the file, not in-process). (3) `removeTestHome` before `rmSync` (the worker's persistent Overlay is a FUSE mount even with the fake ContainerRuntime) and register **one** `t.after` that closes the Factory first — a separate directory hook hits `EBUSY`. (4) `githubEvent({...})` in `test/helpers/fake-event-source.ts` fills owner/repo/number from the url; the file-based fake needs the full `GitHubEvent` JSON. (5) A `wait` whose `for` omits the GitHub kind does not wake: the event stays a pending wake row and arrives at the next turn boundary (my first issue test waited for a comment with `for: ["github_state"]` and saw nothing). (6) The control-tool parameter schema refuses a wrong `github` value before the Factory sees the call (`Validation failed for tool "watch"`), so that refusal has no `Correction:` prefix. (7) `git log` in the e2e's branch has three commits (the bare repo's `Initial commit` is the base).
  - **Tests added (20; suite 709 = 689 + 20):** `test/github-polling.test.ts` (13), `test/github-watch-factory.test.ts` (6), `test/github-watch-e2e.test.ts` (1, real daemon + rootless Podman + the git HTTP remote + fake `gh`, ~2 s of its own plus the run's global setup). Additive fixture edits: `test/wait-factory.test.ts` (`WAIT_EVENT_KINDS` grew), `test/github-unit.test.ts` (the bundled skill folder grew `watching.md`), `test/jobs-unit.test.ts` + `test/usage-cost.test.ts` (`SCHEMA_VERSION` 23), `test/compaction-threshold-summary-factory.test.ts` (the padding above). No assertion weakened. New test helpers: `startFakeGitHub({pulls})`, `githubFixture`, `recorded`, `recordedGitHub`, `FakeGitHub.queries`.
  - **Timings (this session):** 709 tests (689 + 20). Full `--test-concurrency=2` runs with `TMPDIR=/dev/shm/tmp`: **709/709 in 615.0 s** (load 4–5) and **709/709 in 608.3 s** (load 1.6–5.4); then, on the final tree, at load 6.7–14.9 (999.9 s), **706/709** with the three failures all in pre-existing load-sensitive tests — `test/parallel-subagents-e2e.test.ts` ("sa-2's reviewer accepted before sa-1's") and two `test/secrets-e2e.test.ts` Container/wait tests, all 8 of both files green alone in 34 s at load 1. An earlier run at load 8–17 (1229 s) failed two tests — this ticket's e2e (a test probe bug: the branch count is already 2 after the first push; fixed) and the pre-existing `test/session-e2e.test.ts` 240 s wait (green alone in 32 s). New files' own wall time: `github-polling` 0.1 s, `github-watch-factory` 0.6 s, `github-watch-e2e` 2–4 s idle (16 s beside session-e2e at load ≤2). `cd v1 && npm test` 229; `node scripts/v2/smoke-run.mjs` exit 0 (~2 min); `bash scripts/v2/check-glossary.sh` 343 files clean; `npx tsc --noEmit --noUnusedLocals` clean on both projects and the export scan clean; `podman ps -a` / `podman images` empty after every run and no temp dirs left.

- **30 (for 31, 32, 33, 34, 14, 16, 11, R4/R5; read `docs/v2/api.md` → "Git identities and Projects (ticket 30)" and ADR-0013 in full):**
  - **Where the code is.** `src/github/credential-helper.ts` (`gitCredentialHelperCommand`, `gitIdentityEnv`, `cloneCredentialsFor`, `GH_TOKEN`/`GH_HOST` env), `src/github/identity.ts` (`GitIdentitiesService`: CRUD, token-as-Secret, `resolve(id)` → login/host/name/email/token read fresh from the secrets file, `execEnv`), `src/github/api.ts` (`GitHubApiClient` with the injected base URL, `GitHubApiError`, `parseIssueReference`, `composeIssuePrompt`, `MAX_ISSUE_BODY_CHARS`), `src/projects/service.ts` (`ProjectsService`: CRUD + validation of everything a Project names), `src/skills/bundled/github/` + `SkillsService.ensureBundledSkills()`/`BUNDLED_SKILLS`/`GITHUB_SKILL_NAME`/`bundledSkillSourceDir`, `FactoryOptions.githubApiUrl`, `Factory.gitIdentities`/`Factory.projects`/`Factory.github`, `#requireIdentity`, `#identityExecEnv`, `#fetchIssue` in `src/sessions/manager.ts`, `handleGitIdentities`/`handleProjects` in `src/daemon/server.ts`, `CreateSandboxOptions.credentials` → `SandboxStoreOptions.credentials` → `applySandboxSource`, migration 22 (`SCHEMA_VERSION` **22**: `git_identities`, `projects`, `sessions.project`, `sessions.identity`), `web/src/views/IdentitiesView.tsx`, `web/src/views/ProjectsView.tsx`.
  - **For 31 (EventSource polling, watch, Binding):** call `factory.github.getIssue`-style methods on the same `GitHubApiClient` (add `listNotifications`, `getPull`, `listComments`, …) and give it the identity token per call (`options.token`); the base URL is `FactoryOptions.githubApiUrl` → `PAT_A_MAT_GITHUB_API_URL` → real API, and the **loopback fake server pattern** is `startFakeGitHub({token, issues})` in `test/helpers/github.ts` (records `{method, path, authorization, accept}`, 401 on a wrong bearer, 404 otherwise; extend it rather than writing a second fake). The identity token is read with `factory.gitIdentities.resolve(id).token` (fresh each time). `pr_ready` notifications: `NotificationKind` already has it; `BROWSER_NOTIFIED_KINDS` does not. Waits: `WAIT_EVENT_KINDS`/`parseWaitArgs` in `src/sessions/wait.ts` (T25 notes). Allowlist: `Project.allowlist` (validated GitHub logins; nothing reads it yet). Projects are `factory.projects.list()/find(id)`; a Session's `project`/`identity` are on the Session row.
  - **For 32 (Planner):** extend `GitHubApiClient` with `createIssue` (and `addLabels`), extend `startFakeGitHub` to accept `POST /repos/<o>/<r>/issues` and record the body; the bundled `github` skill's `issues.md` recipe is where a new recipe file joins (`BUNDLED_SKILLS` is the list of bundled skill names; the content-hash refresh in `ensureBundledSkills` picks up changed files on the next daemon start, unless the Operator pinned it).
  - **For 33/34:** an epic run reads the Project's `repo`/`identity`/`allowlist`; mentions come from the fake EventSource (same `startFakeGitHub`). Nothing in ticket 30 contacts GitHub.
  - **For 14:** the Tombstone's `project` is now filled from `sessions.project` (`deleteSession`); `prLinks` is still ticket 31's. `git_identities` and `projects` rows are never pruned (the Operator's configuration).
  - **For 16 (CLI):** `POST /api/sessions` now accepts `project` and `identity`, and `model` is optional when the Project has one — a `--project`/`--identity` flag is one `CliOption` + one line in `runLaunch` (T16's table). New error codes to print: `unknown_project`, `unknown_identity`, `identity_without_token`, `issue_not_found`, `issue_identity_required`, `github_api_error`, and (from the identity/project routes) `invalid_secret`, `already_exists`, `unknown_environment`, `unknown_skill`, `unknown_secret`, `unknown_agent_definition`, `role_mismatch`, `invalid_source`, `invalid_recipient`. `--json` prints `project`/`identity` with no CLI change.
  - **For 11/R4 (Dashboard):** new pages `#/identities` (`nav-identities`) and `#/projects` (`nav-projects`); the launch form gained `launch-project` (+`launch-project-note`) and `launch-identity`. Test ids are listed in `docs/v2/api.md` → "Schema, store and the Dashboard". Identity token fields are write-only and cleared on save (keep them so). The Projects page fetches its record lists (environments, workflows, definitions, skills, secrets, identities) once on mount; there is no polling. The Session page shows `session-project` and `session-identity`.
  - **The first-run setup's `git-identity` step is now real** (it was "not built yet" from ticket 17): `SetupServiceOptions.gitIdentities?: () => string[]` (the Factory passes `() => this.#identities.list().map(identity => identity.login)`; `#identities` is constructed just before `#setup` in `src/sessions/manager.ts`), the step is `done` when at least one Git identity is stored — still `optional: true` and never in `missing` — `detail` is `Git identities: <logins>` when done and `GIT_IDENTITY_NOTE` ("No Git identity yet: add one on the Identities page …") otherwise. `SetupView` renders `stepOf("git-identity")?.detail`, puts `data-done` on `setup-git-identity-step`, and a new link `setup-git-identity-link` goes to `#/identities`; creating the first identity is still the Identities page's job, not the wizard's. Two existing tests were adapted (the pinned note text changed with the behaviour): `test/setup-api.test.ts` (new note plus one new test: an identity makes the step done and it is never `missing`) and `test/setup-browser.test.ts` (new note, `data-done="false"`, the link's href).
  - **Test helpers added:** `test/helpers/github.ts` — `makeBareRepo`, `startGitHttpServer` (`git http-backend` + HTTP Basic auth, bound to the host's non-loopback IPv4), `startFakeGitHub`, `hostIpv4`, `FAKE_GH_SCRIPT`, `fakeGhDockerfile`, `parseGhRecording`, `gitBare`, `GIT_BASE_IMAGE`/`ensureGitBaseImage` (called from `test/global-setup.ts`), and `librarySkillNames(daemon)` in `test/helpers/skills.ts`. `test/helpers/daemon.ts` `baseEnv()` now also deletes `PAT_A_MAT_GITHUB_API_URL` (a runner value can never point a test daemon at the real API). `postJson`/`putJson`/`sendMethod` unchanged.
  - **Gotchas:** (1) a rootless Container **cannot reach the host's loopback** (slirp4netns gives it its own; `10.0.2.2` does not forward), so the git HTTP remote binds the host's non-loopback IPv4 — which is what `host.containers.internal` resolves to inside the Container. The fake GitHub API only serves the host, so it stays on `127.0.0.1`. (2) `git push` over HTTP needs `http.receivepack=true` in the bare repo (`makeBareRepo` sets it) and `git http-backend`'s `QUERY_STRING` must have **no leading `?`** — with it the backend silently serves the dumb protocol and `git push` falls back to WebDAV (`PROPFIND`). (3) Git passes `host=<host>:<port>` to the helper; the helper compares `${h%%:*}`. (4) A credential helper's `store` operation receives the token on stdin — ours reads stdin and does nothing; never log it. (5) The identity's `host` must match the remote's host or the helper answers nothing — an e2e identity for a local HTTP remote must set `host` to that address (`startGitHttpServer` returns `baseUrl`; use `hostIpv4()`). (6) `resolveModel` for a faux model validates the script has turns for the slot you name, so a Project's default model is validated by `parseModelSpec` + `providers.endpoint` instead (like a Tier's) — never call `resolveModel(..., {slot: "project"})`. (7) A Project with no `workflow` is validated against the **one-shot** Workflow (its Slots and options). (8) The per-Session `/skills` view is removed when a Session ends — assert the skill's files in the **library** (`<home>/skills/github`) or inside a Container (`/skills/github`), not in `sessions/<id>/skills` after completion. (9) The Dashboard launch form does **not** auto-approve Final approval: a browser test that launches must approve through `POST /api/sessions/{id}/final-approval`. (10) A fresh Skill library is **not empty** since ticket 30 (the bundled `github` skill): tests that meant "no skill of the Operator's" now use `librarySkillNames(daemon)` (`["github"]`) — `test/skills-api.test.ts` and `test/dashboard-skills.test.ts` were adapted additively; `test/events-hub.test.ts` `sessionOf` gained `project: null, identity: null`; `test/usage-cost.test.ts` and `test/jobs-unit.test.ts` pin `SCHEMA_VERSION` 22. (11) The fake `gh` writes to `/scratch/.gh-invocations` in the **Container**; read it on the host at `<home>/sessions/<id>/agents/<slot>/scratch/.gh-invocations`. (12) The test Environment for the e2e builds on `localhost/pat-a-mat/git-base:1` (built by the global setup, ~5 s, no network in the test); `podman rmi` it if a single-file run leaves it behind — the image name-based baseline trap (T14/R3).
  - **Timings (this session):** 689 tests (666 + 23: 11 `github-unit`, 4 `git-identities-api`, 4 `projects-api`, 2 `github-e2e`, 1 `dashboard-projects`, and the 1 new `setup-api` test for the now-real `git-identity` step). Full `--test-concurrency=2` runs with `TMPDIR=/dev/shm/tmp`, each from an empty image store: **two consecutive green runs on the committed tree — 689/689 in 275.3 s and 274.5 s at load 1.6–2.1**; four earlier runs at higher load (1.3→25 spikes, 601–1025 s wall) were 689/689 twice (601.6 s; the two green ones above) and failed only in pre-existing load-sensitive tests: `parallel-tools-e2e` (turn wall 12 900 ms against the 10 672 ms bound — the three exec spawns, not the parallel window (2 047 ms), stretched), `parallel-subagents-e2e` ("sa-2's reviewer accepted before sa-1's": the 1 800 ms `delayMs` on sa-1's worker is not enough when the host stalls; the file is 4/4 green alone 3/3 times at load 1.4–3.5), `jobs-e2e`'s `job_kill` test and `multi-task-conflict`'s 120 s completion wait. New files' own wall time: `github-unit` 0.1 s, `git-identities-api` 2 s, `projects-api` 10 s (incl. its own daemon), `github-e2e` 10.5 s (incl. the Environment build), `dashboard-projects` 3 s. The global setup's new git-base image build adds ~5 s once per run (cached across runs when the image survives). `node scripts/v2/smoke-run.mjs` exit 0 (~2 min; its `setup: git identity` line now carries the new note); `cd v1 && npm test` 229; `bash scripts/v2/check-glossary.sh` 313 files clean; `--noUnusedLocals` (both projects) and the export scan clean; `podman ps -a` / `podman images` empty after every run. `/` was full (0 bytes free) twice during this session — the host is shared; `TMPDIR=/dev/shm/tmp` is mandatory here.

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
    (the agent loop, v1's per-run HTTP service, orchestrator, config, scripts, tests,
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
  - **Superseded by 06:** the 03 statements that the reviewer's Sandbox is
    read-only and that the Sandbox is a plain directory no longer hold. Since
    06 the worker works in an Overlay, the reviewer gets a fresh Review view
    whose writes are discarded (plus `/notes`), and the Session completes on
    one flattened Layer (`docs/v2/sandbox-store.md`).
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

- **05 (read before 06, 09, 11, 12, 13, 14, 15, 16, 18, 22, 26; the API is in
  `docs/v2/api.md` → "Providers, model metadata and Provider limits"):**
  Providers, model metadata and Provider limits are in. `npm test` =
  **116 tests** (45 new: 21 `test/provider-limits-logic.test.ts`, 10
  `test/provider-limits.test.ts`, 9 `test/providers-api.test.ts`, 3
  `test/secrets-file.test.ts`, 2 `test/dashboard-providers.test.ts`);
  `cd v1 && npm test` still 229. Two existing tests were adapted, neither
  weakened: `test/session-e2e.test.ts` now expects `provider_not_configured`
  for `anthropic/claude-sonnet` (ticket 05 arrived; the message no longer says
  "ticket 05"), and `test/helpers/session.ts`'s `readTrace` skips the new
  `kind: "end"` lines of the trace. No other existing test changed.
  - **`npm test` now passes `--test-concurrency=2`** (it ran every file at
    once before). With twelve test files, seven of them Podman-heavy, on a host
    shared with other work, the suite stretched from 19 s to 60–80 s under load
    and the timing-sensitive Podman tests started failing — 03's one-shot
    Session, 04's crash and abort tests and 05's limits tests alike, because
    each has fixed waits (`settle(2_500)` before a crash, `sleep 2` in a
    Container, a `pgrep` right after an abort) that a slow host outruns. Two
    files at a time is green even at load 5 and takes ~50–60 s on a quiet host,
    ~100 s then; four at a time was 23–36 s when quiet but flaked under load.
    **Robustness over wall clock.** Anyone adding Podman-heavy files should
    keep this in mind, and R1 may want to replace 03/04's fixed `settle` waits
    with waits for the thing they actually expect.
  - **Never launch a Session on a catalog or custom Provider in a test**, even
    with a fake key: resolution succeeds and pi-ai would make a real request.
    Only `faux/m1` Sessions run in the suite. (This happened once during
    development by mistake — the launch-refusal test now asserts each state
    immediately after setting it up, and only ever expects a `400`.)
  - **What is new in the schema and the store.** `AgentStatus` gained
    `queued` (idle → **queued** → working → done/failed); `AgentSummary.status`
    may be `queued`. SQLite schema version is now **4**: tables `providers`
    (`limits` as JSON text) and `provider_models` (`discovered` and
    `overrides` as two JSON columns, so an edit can hand a field back to
    discovery). `FactoryStore` gained `createProvider/getProvider/
    listProviders/updateProvider/deleteProvider/listProviderModels/
    getProviderModel/upsertProviderModel/deleteProviderModel`.
  - **New modules.** `src/providers/catalog.ts` (pi-ai's catalog),
    `src/providers/limits.ts` (semaphore, budget window, limiter, retry
    classifier, `limitedStream`), `src/providers/discovery.ts` (a custom
    endpoint's `GET <baseUrl>/models`), `src/providers/service.ts` (`ProviderService`:
    the records, the keys, the limiters, model resolution) and
    `src/secrets/secrets-file.ts` (`SecretFile`, `maskKey`,
    `providerKeyName`, `namedSecretName`). `Factory.providers` exposes the
    service; `server.ts` has a `handleProviders` router.
  - **Where the limits sit.** `resolveModel` wraps the Provider's own
    `streamSimple` in `limitedStream({limiter, modelId, underlying, agent})`.
    The pause gate (`beforeRequest`) still runs first, in
    `PiAgentRuntime.streamFn`; the slot is then taken inside the wrapper and
    released in a `finally` when the stream settles (success, error, throttle
    or outage). **Deviation from the 04 note:** the release is in the limits
    wrapper's `finally`, not literally in `PiAgentRuntime.streamFn`, because a
    retried request re-acquires the slot per attempt (a retry never holds a
    slot while it backs off).
  - **Limiters are shared for the daemon's life** (`ProviderService.limiters`,
    one `ProviderLimiter` per Provider id — ADR-0001's "one in-process
    semaphore"), so every Session of the machine shares the concurrency
    semaphore, the budget windows, the throttle level and the outage state.
    `ProviderLimiters.for(id, limits)` re-reads the limits on every request, so
    an edit applies to the next request. A per-model `concurrency` or
    `requestBudget` override gets its own bucket, acquired before the
    Provider's; **an override can only tighten a Provider cap** (the Provider's
    own bucket still applies to the total).
  - **The `queued` state.** `Factory.#agentHooks(running, slot)` is passed to
    `resolveModel` as `agent`: `onWait(true|false)` writes `queued` / `working`
    to the Agent row (only while its status is `working` or `queued`, so it can
    never overwrite `idle`/`done`), `waitWhilePaused` is `gate.pass` and
    `isPaused` is `gate.paused`. So the limiter parks a paused request at the
    pause gate, holding no slot, and `enter()` re-checks the pause *after* it
    acquires, giving the slot and the budget reservation back if the Session
    was paused while it queued. `#phase`, `#run`, `#discardRun` now reset both
    `working` and `queued` to `idle`. An Agent parked at the pause gate is
    **not** `queued`. `queued` covers slot, budget and backoff waits.
  - **Retry policy in one place.** `classifyFailure(message)` →
    `abort | throttle | outage | fatal`. Throttle: 429, too many requests,
    rate-limit, overload, usage-limit, quota, billing, allowance, "limit
    reached", "at capacity", slow_down. Outage: 5xx, gateway, network,
    connection/socket, timeout, "terminated", dropped stream, "temporarily",
    pool/table exhausted (pi-ai's `isRetryableAssistantError` wording plus
    v1's). Fatal (never retried): everything else — a 400, a rejected key, a
    context overflow, the faux script running out. Throttle delay:
    `backoffDelay(level)` with `level` doubling per throttle and halving per
    success (one level per Provider); outage: v1's schedule under one
    `budgetMs` per outage, cleared by any success. Every wait is a cancellable
    `sleep(ms, signal)` (timer cleared, promise rejects on abort) so an abort
    or a daemon shutdown returns at once.
  - **A retried request leaves no trace in the conversation.** The wrapper
    holds back the `start` event until real content or the terminal event
    arrives; a failed attempt whose stream has delivered no content is dropped
    and retried, so no failed assistant message reaches the transcript (unlike
    v1, which trimmed them). For that to work a **faux error turn carries no
    content** (`fauxTurnsToResponses` no longer pushes an empty text block for
    `stopReason: error|aborted`) — a real Provider that fails mid-stream after
    content is *not* retried.
  - **Fixed a 04 timer leak:** `abort()` and `giveFinalApproval()` waited with
    `Promise.race([running.done, delay(15_000)])`, whose timer was never
    cleared and kept the daemon process alive for 15 s after SIGTERM (a test
    that aborted a Session then stopped the daemon paid 5 s of SIGKILL). Now
    `waitAtMost(promise, ms)` clears its timer; `close()` uses it too.
  - **Faux script and trace additions.** A turn may have `delayMs` (a slow
    turn). Error turns are scripted as before (`stopReason` + `errorMessage`).
    `PAT_A_MAT_FAUX_TRACE` now writes **two** lines per request:
    `{kind:"request", id, at, slot, provider, model, request, messages}` and
    `{kind:"end", id, at, slot, provider, model, request, durationMs,
    stopReason}`, where `id` carries a per-Agent tag (two Agents' first requests
    used to collide). `test/helpers/session.ts` has `readTraceEvents`,
    `traceSpans` and `maxInFlight(spans)` (end lines at the same millisecond
    sort before start lines, so an honest high-water mark of overlapping
    streams); `readTrace` still returns request lines only.
  - **For 09 (Secrets):** reuse `SecretFile` (`src/secrets/secrets-file.ts`):
    `get/set/delete/has/names/mode`, names `namedSecretName(name)` =
    `secret/<NAME>`; Provider keys are `provider/<id>` in the same file. Keep
    `maskKey` as the only way a value leaves the Factory. Grants, redaction and
    injection into Containers are not built here. The secrets file is written
    atomically (temp + fsync + chmod 0600 + rename) in the `0700` data dir.
  - **For 11 (Dashboard):** new page at `#/providers` (`ProvidersView`), nav
    buttons `nav-sessions` / `nav-providers` in the footer; test ids:
    `provider`, `provider-name`, `provider-kind`, `provider-key-mask`,
    `delete-provider`, `provider-kind-select`, `provider-catalog-id`,
    `provider-custom-id`, `provider-custom-name`, `provider-base-url`,
    `provider-models`, `provider-discover`, `provider-api-key`,
    `save-provider`, `provider-error`, `provider-editor`, `provider-key-state`,
    `provider-key-input`, `save-provider-key`, `remove-provider-key`,
    `limits-concurrency`, `limits-budget-requests`, `limits-budget-window`,
    `limits-throttle-base`, `limits-throttle-retries`, `limits-outage-base`,
    `limits-outage-budget`, `limits-per-model`, `save-provider-limits`,
    `discover-models`, `provider-model`, `model-pinned`, `model-name`,
    `model-context-window`, `model-max-output`, `model-reasoning-levels`,
    `save-model-metadata`, `delete-model`. The launch form gained
    `launch-provider` (a `<select>` of Providers) and kept `launch-model` as an
    `<input list>` combobox fed by `#launch-model-options` whose value is the
    full `<provider>/<model>` string, so the existing browser tests' `fill()`
    and every test id still work. The Session page shows
    `agent-status-<slot>` with `.status-queued` / `.status-working` badges. The
    Providers page fetches once (no polling); the rest still polls.
  - **For 12 (Container lifecycle):** treat a `queued` Agent like a `working`
    one — it is about to work, so do not stop its Container.
  - **For 13 (usage and cost):** each model's price is in
    `Provider.models[].cost` (USD per million tokens, discovered from the
    catalog and editable); assistant messages in the transcript carry pi-ai
    `usage`. Nothing sums them yet.
  - **For 14/15:** nothing new to reuse; a Provider delete drops its key.
  - **For 16 (CLI):** the Provider endpoints are the table in `api.md`
    (`DELETE /api/providers/{id}` is `204` with no body); the launch body's
    `model` is `<provider>/<model>`.
  - **For 18/19/20/21:** a Session has one `model` string for every Slot; a
    per-Slot model is a `LaunchSessionRequest` change, not a Provider one.
  - **For 22 (token budget):** the seam for another cap is
    `ProviderLimiter.enter(modelId, signal, agent)` plus `limitedStream`;
    a per-Session budget can be composed as one more bucket there.
  - **For 26 (compaction):** read `contextWindow` / `maxTokens` from
    `ModelMetadata` (overrides win); `ResolvedModel.model` already carries the
    effective values, and `reasoningLevels` says which thinking levels the
    model supports.

- **06 (read before 07, 08, 12, 14, 20, 21, R1; the full design is in `docs/v2/sandbox-store.md`):**
  The layered Sandbox store is implemented in `src/sandbox/` and the one-shot
  Session runs on it: the worker works in an Overlay, `submit_result` freezes a
  Checkpoint, each review round gets a fresh Review view plus persistent Notes,
  accepting deletes the Notes and integrates the Checkpoints fast-forward, and
  the Session completes with one flattened Layer. `npm test` = **137 tests in
  ~43–49 s** (19 new seam-2 tests in `test/sandbox-store.test.ts`, a new
  `test/recovery.test.ts` crash-with-mounts test, a semaphore test in
  `test/provider-limits-logic.test.ts`); `cd v1 && npm test` = 229. Full suite
  run twice green, no Podman containers/images, FUSE mounts, processes or temp
  dirs left.
  - **Layout** (per Session at `<home>/sessions/<id>/sandbox/`):
    `store.json` (atomic: temp + fsync + rename; the only metadata: stack,
    Layer records, Overlay records, Notes, archive record), `layers/<Layer>/tree/`
    (immutable: base, checkpoint, flattened), `overlays/<id>/{upper,work,view}`
    (`view` is the Container's `/sandbox`), `views/V<NNNN>/{upper,work,view}`
    (throw-away Review views), `notes/<name>/` (reviewer's `/notes`),
    `exports/export-NNNN.tar`, `tmp/`.
  - **Mechanism:** host `fuse-overlayfs` mounts (ticket 01 primary), bound into
    Containers with `--volume view:/sandbox:rw`; Containers run as uid 0;
    `ContainerSpec`/`Container.view` gained `notes?` (`/notes`, reviewer only).
    `fuseMechanism()` reports availability; without `fuse-overlayfs`/
    `fusermount3` the store throws `overlay_mechanism_unavailable` naming the
    kernel-in-Container fallback (macOS script). **No ADR change**: ADR-0003
    stands and no new ADR was written; details are in `sandbox-store.md`.
  - **Checkpoint lifecycle:** `checkpoint(overlay, {label, key})` copies the
    Overlay's delta into a canonical kernel-format Layer (whiteouts are char
    0/0; opaque dirs get `user.overlay.opaque=y` only when the lower stack has
    the path; `.wh..wh..opq`/`.wh..opq` dropped) and then **resets the Overlay
    over that Checkpoint** (unmount view, clear upper/work, remount with
    Checkpoint on top). Each Checkpoint is therefore a delta since the previous
    one. `key` (one-shot: `submit:<round>`) makes freezing idempotent for
    recovery. A crash between recording and resetting leaves `resetPending`
    in `store.json`; `openOverlay` finishes the reset. **Checkpoints outlive
    their Overlay**: `discardOverlay` keeps them; `flatten`/`archive` drop the
    unintegrated ones. `openSandbox` GCs only Layer dirs with no record.
  - **xattrs:** canonical opaque markers are written through `setfattr` if
    present, else `python3` (`os.setxattr`); this host has no `setfattr` so it
    uses `python3`. `PAT_A_MAT_XATTR_HELPER=none|setfattr|python3` forces it.
    Without a helper a Checkpoint of new directories still works; an opaque
    directory over existing lower content fails with `xattr_unavailable` naming
    the paths. Other xattrs are not carried into Checkpoints.
  - **Integration:** appends a Checkpoint as the new top Layer only when its
    base is a prefix of the stack and **no changed path is the same as, or an
    ancestor/descendant of, a path changed by a Layer added above the base**.
    The Conflict `paths` are the sorted conflicting paths from both sides.
    Stale base (not a prefix) is a Conflict naming the Checkpoint's changed
    paths. Idempotent (`applied` if already in the stack). No content ever
    combined. `integrate(cp, { exclude: (path) => boolean })` is the hook for
    08 (Cache paths) and 21 (`.gitignore`); **neither is wired in 06** and
    gitignored files are not dropped yet.
  - **Review views and Notes:** `openReviewView(cp, {notes})` mounts a fresh
    view over `cp.base + [cp]` with a throw-away upper; writes succeed and are
    discarded with the view; `discardView` unmounts and deletes it.
    `openNotes(name)`/`deleteNotes(name)` manage `<root>/notes/<name>`; Notes
    are never in a Layer and the worker Container has no `/notes` mount
    (`resolveAgentPath` admits `/notes` only when the view has it). One-shot
    uses `notes: "reviewer"`, deleted on `accept_result`. Shared scratch stays.
  - **Containers:** `src/container/managed.ts` `ManagedContainer` wraps
    `runtime.create(spec)`: `setSandboxHost` (only while no Container runs),
    `remove()` kills the Container but allows a later `exec` to start a new one
    with the current spec, `dispose()` ends it. The Factory removes the worker
    Container before `checkpoint` (the Overlay view is remounted) and the
    reviewer Container before `discardView`; the reviewer gets a new view path
    each round (`setSandboxHost`), so its Container is recreated per round
    under the same deterministic name. `containers.ts`/labels unchanged.
  - **Recovery:** `cleanupOrphanViews(home, keep, log)` runs at the top of
    `Factory.recover()` (before `listen`): unmounts every mount under the data
    dir, kills stray `fuse-overlayfs` processes, removes `views/` and `tmp/`;
    for Sessions **not** in `keep` also removes Overlays and unintegrated
    Checkpoints; for resumed Sessions keeps Overlay uppers/records. The store's
    `openOverlay(id)` restores an Overlay (upper + stack) and `checkpoint(key)`
    returns the recorded Checkpoint; `Factory.close()` unmounts views but
    keeps Overlay uppers. `test/helpers/daemon.ts` `removeTestHome`/`stop` and
    `test/global-setup.ts` sweep stray `pat-a-mat-` FUSE mounts, processes and
    temp dirs (setup and teardown).
  - **Measured usage numbers (seam-2 tests):** a 200,006-byte Sandbox plus a
    32-byte delta Checkpoint: Checkpoint `bytes` = 32, total `200,006 → 200,038`
    (+32 exactly; `checkpoint.bytes * 1000 < stackBytes`); Overlay upper before
    freezing = 32; flattening 150,024 bytes across 3 replaced Layers gives
    50,014 bytes in one flattened Layer. `usage()` measures live on disk
    (apparent bytes = file content + symlink targets; `diskBytes` = st_blocks ×
    512); per-Layer, stack, checkpoint, Overlay, view, Notes, exports and totals.
  - **Baselines for later tickets (all nine methods implemented and tested):**
    - **07:** `createSandbox({root, source})` implements only `{kind:"empty"}`;
      `clone`, `host-path`, `archive` exist in `SandboxSource` and throw
      `unsupported_source` naming ticket 07. `export()` writes a deterministic
      ustar+PAX tar to `<root>/exports/export-NNNN.tar` (`src/sandbox/tar.ts`,
      `writeTarFile`) and returns `{format, file, relative, bytes, sha256,
      entries}`; no tar reader/import, no REST download yet — 07 adds both
      (round-trip test lives there), plus Import roots and prompt upload.
    - **08:** Cache paths are not modelled: the store only has the `exclude`
      hook in `integrate`. Add per-Agent cache Overlays over a shared cache
      directory outside the Layers (fresh upper per Agent, discarded when the
      Agent finishes) and mount them (plus static read-only harness helpers) in
      the Container — `ContainerSpec`/`ManagedContainer` currently support
      `sandbox`, `scratch` and `notes` only. Container user policy (uid 0 for
      FUSE) and the environment description in prompts are 08's. Harness `rg`
      makes `grep` run inside the Container.
    - **12:** `ManagedContainer.remove()` + lazy `exec` is the restart seam; a
      stopped Container must not have its view unmounted/remounted underneath
      it — remount only after removing it (as `checkpoint` and review rounds
      do). The reviewer's view changes every round, so its Container is
      removed before `discardView`. An idle worker during
      `awaiting_final_approval` currently has no running Container (it was
      removed when the Overlay was reset) while its Overlay view stays mounted.
    - **14:** `archive()` is the baseline: unmounts/drops views, Overlays,
      Layers, Notes and `tmp/`, keeps `exports/` and `store.json` with
      `archived` record; idempotent (`alreadyArchived`); transcripts/plans/
      stats outside the store are untouched. 14 adds delete/purge/tombstones,
      caches, scratch, usage history, the free-space guard and the UI; it runs
      `scanGitHazards()` before archive/delete.
    - **20/21:** use one Overlay per Subagent (ids valid `[A-Za-z0-9._-]`, ≤64
      chars) and one Notes name per reviewer (e.g. the subagent id); Checkpoints
      survive `discardOverlay`, so an Overlay can be closed as soon as its
      Checkpoint is frozen. `integrate` rule: same path or ancestor/descendant
      conflicts (two branches both adding the same new directory path conflict;
      directory metadata changes conflict with descendants) — conservative by
      design. Not implemented: `.gitignore` matching/dropping, Cache path
      exclusion wiring, `orchestratorWrites` Overlay. `exclude` is the predicate
      to pass.
    - **11/15/R1:** no API or Dashboard change in 06; the Session Sandbox path
      is unchanged (`sessions/<id>/sandbox`, now a store directory). For R1:
      the crash tests use fixed settles in places; the new crash test polls
      `waitFor` on the view file and mounts. Full suite wall time ~43–49 s
      (no regression; was ~50–60 s quiet for 116 tests). One isolated run of
      `test/recovery.test.ts` alone took >5 min once on the advisor's host
      before completing in 23 s (the global setup's first-run image pull);
      the full suite was consistently ~43 s.
    - **For 14 (disk guard):** `flatten()` transiently holds both the replaced
      Layers and the new merged Layer (up to ~2× the final tree) before
      dropping the old ones; account for that peak. A failed/aborted Session
      now deletes its Notes and discards its Overlay in the run's `finally`;
      `verifyLayer` cannot see a changed opaque xattr (the manifest covers
      path/type/mode/content only; `store.json`'s `opaqueDirs` is the record).
  - **Test helpers added:** `test/helpers/sandbox.ts` (`sandboxRoot`,
    `workerOverlayView`, `reviewerNotesDir`, `sandboxStack`, `flattenedTree`,
    `readFlattenedFile`, `flattenedHas`, `fuseMountsUnder`). The T03/T04 tests
    were updated honestly, not weakened: the reviewer read-only assertions
    became discard/Checkpoint-unchanged/next-round-unaffected assertions (plus
    Notes persistence across rounds, Notes deleted on acceptance, worker cannot
    reach `/notes`, final flattened Layer content), and the old plain
    `sandbox/notes.txt` paths became the Overlay view (while running) and the
    flattened Layer (after completion).

- **07 (read before 08, 14, 16, 20/21, 30, 31, R1; the API is in
  `docs/v2/api.md` → "Sandbox sources", "POST /api/uploads",
  "GET /api/sessions/{id}/export", "GET/PUT /api/settings"; the store side is
  in `docs/v2/sandbox-store.md` → "Sources"):**
  The four Sandbox sources, the Import roots setting, the upload endpoint and
  the export download are implemented. `npm test` = **153 tests in ~55–90 s**
  depending on host load (11 new store-level tests in
  `test/sandbox-sources.test.ts` — no Podman, ~0.6 s; 4 API tests in
  `test/sandbox-sources-api.test.ts` with real rootless Podman, ~16 s; 1
  Playwright test in `test/dashboard-sources.test.ts`, ~4 s); `cd v1 && npm
  test` = 229.
  - **Where the code is:** `src/sandbox/sources.ts`
    (`applySandboxSource(source, tree, { importRoots, log, credentials })`,
    `validateImportRoots`, `validateCloneUrl`, `validateCloneBranch`);
    `src/sandbox/tar.ts` (`extractTarFile`, `ARCHIVE_LIMITS`); `src/settings.ts`
    (`SettingsService`, setting key `sandbox.importRoots`); `src/uploads.ts`
    (`UploadStore`, `<home>/uploads/<id>.tar` + `<id>.json`); `Factory.settings`,
    `Factory.uploads`, `Factory.exportSession(id)` in
    `src/sessions/manager.ts`; routes in `src/daemon/server.ts`.
  - **The source fills Layer `L0001` in `Factory.launch`, before the Session row
    is created**, so a source that cannot be used is a `400` on
    `POST /api/sessions` and leaves no Session, no Sandbox directory and no
    consumed upload behind. `SandboxStore.create` removes the Layer dir (and the
    store root when it created it) when the source throws. `#run` still falls
    back to `createSandbox({ source: { kind: "empty" } })` for a Session with no
    store. `Session` gained **no** `source` field (recorded as a gap).
  - **For 30 (Git identity):** the seam is `SourceOptions.credentials =
    { config?: string[]; env?: Record<string, string> }` in
    `src/sandbox/sources.ts` (`cloneInto`): each `config` entry becomes a
    `-c <entry>` before `clone`, and `env` is merged into the clone's
    environment. The clone today: args `-c core.hooksPath=/dev/null -c
    advice.detachedHead=false clone --quiet --no-local [--branch <b>] -- <url>
    <tree>`; env `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=false`,
    `SSH_ASKPASS=false`, `GIT_SSH_COMMAND="ssh -oBatchMode=yes"`,
    `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
    `GIT_LFS_SKIP_SMUDGE=1`, `LC_ALL=C`; timeout 60 s. URL rules: no leading
    `-`, no git remote helper (`<helper>::<address>`, e.g. `ext::`). To plug in
    an identity, pass e.g. `config: ["credential.helper=!<script>"]` or
    `env: { GIT_ASKPASS: … }` — but **`CreateSandboxOptions` does not carry
    `credentials` yet** (nothing uses it): 30 must add it to
    `CreateSandboxOptions`/`SandboxStoreOptions` and pass the Session's
    identity from `Factory.launch`. The clone source stores neither the URL nor
    the branch anywhere; 30/31 that need the Session's repository should add a
    `source` record to `Session` or read `git remote get-url origin` from the
    clone's `.git/config`.
  - **For 08 (Environments):** Layer 0 now holds real content (an imported
    tree, a clone including `.git`, an extracted archive); the Container mount
    set is unchanged (`sandbox`, `scratch`, `notes`), so Cache paths and helper
    binds are still 08's. A cloned repo's `.git` lives in the Layer (and in
    every Checkpoint that touches it). Host-path imports refuse fifos, sockets,
    devices and `.wh.` names; archives are capped (32 MiB file, 20 000 entries,
    256 MiB declared content, decompressed ≤ content + 16 MiB).
  - **For 14 (disk & retention):** imports can be large (a clone or an archive
    fills Layer 0). `<home>/uploads/<id>.tar` (+ `.json`) is consumed by a
    successful launch, kept when the launch fails and never pruned — 14 should
    prune unused uploads (`archive()` leaves `uploads/` alone). Every export
    download writes a new `exports/export-NNNN.tar` with identical bytes; 14
    should prune them (`usage().exportsBytes` counts them).
  - **For 16 (CLI):** `POST /api/sessions` takes `source`; a prompt file is just
    text in `prompt` (read it client-side); `POST /api/uploads?name=<name>`
    takes raw bytes (`Content-Type: application/octet-stream`) and returns
    `{ id, name, bytes, sha256, createdAt }` for `source.upload`;
    `GET /api/sessions/{id}/export` streams the tar with
    `Content-Disposition: attachment; filename="pat-a-mat-<id>.tar"` and
    `X-Export-Sha256`; `GET`/`PUT /api/settings` hold the Import roots. Codes to
    print: `invalid_source`, `import_root_denied`, `invalid_import_root`,
    `unsupported_entry`, `archive_too_large`, `payload_too_large` (413).
  - **For 20/21:** a Subagent runs in its parent's Sandbox — do **not** call
    `createSandbox` again (`already_exists` once `store.json` is there);
    `openSandbox` + `openOverlay` per Subagent is the path. Imported content
    and `.git` behave like any other Layer content in Integration.
  - **For 11/15/R1 (Dashboard):** new `#/settings` route (`SettingsView`, nav
    `nav-settings`, test ids `import-roots`, `save-settings`, `settings-saved`,
    `settings-error`, `import-roots-count`); the launch form gained
    `launch-source` (`empty` | `clone` | `host-path` | `archive`) with
    `launch-clone-url`, `launch-clone-branch`, `launch-host-path`,
    `launch-archive`, plus `launch-prompt-file` and `launch-prompt-file-name`;
    the Session page gained `export-session` (fetches the tar with the bearer
    token and saves a blob URL — the token is never in a URL). `launch-prompt`,
    `launch-provider`, `launch-model` and `launch-model-options` are unchanged,
    so the existing browser tests pass untouched.
  - **Test helpers added:** `test/helpers/daemon.ts` `putJson`, `postBytes`,
    `getBytes`.
  - **Gotchas:** a settings GET that lands after the Operator typed used to
    wipe the field — `SettingsView` keeps a `useRef` "edited" flag; keep that
    pattern in later settings pages. `git clone --no-local` for a local path
    gives a packfile and shares no inode with the source (asserted). GNU `tar`
    archives (plain, `-z`, `--format=posix`) extract to the same manifest as
    `writeTarFile` output (asserted). Playwright's `download.path()` works for
    the blob export download. Running a single test file without the global
    setup leaves the Environment image behind (`podman rmi` it).

- **08 (read before 09, 10, 11, 12, 13, 14, 15, 16, 18, 20/21, 26, R1; the API is
  in `docs/v2/api.md` → "Environments (ticket 08)", the mount set and the
  derived paths in `docs/v2/sandbox-store.md`):**
  Environments are implemented: records (a Dockerfile file, an agent-facing
  description, Cache paths, a nested-Podman flag and the build state), images
  tagged by the Dockerfile's content hash with a streamed build log, harness
  helpers (`rg`) mounted read-only, per-Agent Cache path Overlays over a
  Session-shared cache, nested rootless Podman without privileged mode, the
  Environment choice at launch and a Dashboard page.
  - **Where the code is:** `src/environments/default-environment.ts` (ids,
    Dockerfile paths, `environmentHash`, `environmentTag`),
    `src/environments/service.ts` (`EnvironmentService`: records, validation,
    `build`, `resolveForLaunch`), `src/environments/harness-helpers.ts`
    (`prepareHarnessHelpers`, `nestedPodmanConfigFile`),
    `src/sessions/caches.ts` (`SessionCaches`, `derivedPathsOf`,
    `ensureCacheMountPoints`), `src/sessions/environment-prompt.ts`
    (`environmentSection`, `systemPromptFor`), `src/container/podman.ts`
    (`buildImage`, `imageExists`, `NESTED_PODMAN_ARGS`, `NESTED_PODMAN_CONFIG`,
    `CONTAINER_PATH`), `src/container/types.ts` (`containerMounts`, `CacheMount`,
    `ImageBuildRequest`/`ImageBuildResult`), `src/sandbox/format.ts`
    (`DerivedPaths`, `isDerivedPath`, `isDerivedAncestor`),
    `src/sandbox/orphans.ts` (`cleanupSessionCaches`), the routes in
    `src/daemon/server.ts` (`handleEnvironments`), the store migration 5
    (`SCHEMA_VERSION` **5**: an `environments` table, and `sessions.environment`
    + `sessions.image`), `web/src/views/EnvironmentsView.tsx`.
  - **An Environment's Dockerfile is a plain file** at
    `<data dir>/environments/<id>/Dockerfile` (its directory is the build
    context); the SQLite row holds name, description, Cache paths, nested flag
    and build state. The Dockerfile is read on every request, so an edit by
    hand is seen at once; `dockerfileHash` is recomputed every time and `built`
    is `builtHash === dockerfileHash && image === tag`.
  - **Image tag = content hash**, `localhost/pat-a-mat/env:<sha256[0:12]>` of the
    Dockerfile text, **not** per Environment id: two Environments with the same
    Dockerfile share one image, and editing a Dockerfile back to an earlier one
    reuses the older image. `POST /api/environments/{id}/build` answers
    `200 text/plain` and streams `podman build --progress=plain` output as it
    arrives (one response per build, not an event stream — ticket 11's
    WebSocket does not change that; the recorded `buildLog` is capped at 512 KiB
    and a build may print at most 16 MiB); a failed build is **not** an HTTP
    error: the stream ends with `[pat-a-mat] the build of … FAILED: …`,
    `buildError` and `buildLog` are recorded, and the last working
    `image`/`builtHash` stay.
    `force: true` rebuilds an unchanged Dockerfile; without it the stream is one
    `[pat-a-mat] reused …` line and `builtAt` does not move.
  - **Launch:** `POST /api/sessions` takes `environment` (id; default `default`).
    `400 unknown_environment` for an id that is not there, `400
    environment_not_built` for an Environment whose image does not match its
    Dockerfile or is gone from Podman's store — **checked before any Session or
    Sandbox is created**. The **built-in default** Environment is the one
    exception: it is built on demand at launch (ticket 03's behaviour, and what
    the test global setup relies on). `Session` gained `environment` and `image`.
  - **Delete policy:** the built-in `default` cannot be deleted; an Environment a
    Session that is **not over** is running in cannot be deleted (`409
    invalid_state` — that Session resumes in it). Otherwise the record and the
    Dockerfile directory go and the **image stays** in Podman's store (ticket 14
    prunes unused images), so a Session that already ran keeps its image and is
    unaffected. Recovery reads the Session's `environment` and `image` (not the
    Environment's current image), so editing an Environment never moves a
    running Session; a missing Environment/ image on recovery fails the Session
    with a message (`#resumeEnvironment`).
  - **Cache paths:** syntax is a path inside the Sandbox view — `/sandbox/target`
    or the same relative to it; stored as `/sandbox/<path>`. Refused: `/sandbox`
    itself, `..`, anything outside `/sandbox`, duplicates, nesting (one cache
    path inside another), more than 20. Directories:
    `<home>/sessions/<id>/caches/shared/c<i>` (the Session's shared cache, the
    Overlay's **lower** layer) and `<home>/sessions/<id>/caches/agents/<slot>/c<i>/{upper,work,view}`
    (that Agent's own upper, mounted at the Cache path inside its Container).
    The shared cache is never written through a view (writes copy up), so it is
    a per-Session base every Agent sees; each Agent's writes are its own and are
    discarded when it finishes. `SessionCaches.discardAgents()` runs at the
    start of every run, `removeAll()` when the Session ends (completed, failed,
    aborted); a graceful daemon shutdown discards the Agent caches and keeps the
    shared one.
  - **The mount point problem (important for anyone touching mounts):** Podman
    creates a missing bind-mount **destination** itself, inside the Sandbox
    view — i.e. in the Overlay's upper directory, where it would show up as a
    change. So the Factory creates the mount points before the Container starts
    (`ensureCacheMountPoints`) and tells the store they are **derived paths**
    (`SandboxStoreOptions.derivedPaths`, relative to the Sandbox root):
    `detectChanges`, `copyDeltaTree`, `copyMergedView` and the `exclude`
    predicate the Factory now passes to `integrate` leave a Cache path, anything
    below it and an *empty* directory that exists only to hold one out. A
    directory that also holds real files (`.cargo` next to the Cache path
    `.cargo/registry`) is a normal change. Verified at four levels in
    `test/environments-cache.test.ts`: the cache views (seam 2), the store
    (seam 2), a live Session (changed paths, Checkpoint, flatten, export) and a
    crash with a cache view mounted.
  - **Harness helpers:** `@vscode/ripgrep@1.18.0` (a new npm dependency) ships a
    **statically linked** ripgrep 15 in its platform packages
    (`@vscode/ripgrep-linux-x64/bin/rg`, 5.7 MB), with no postinstall and no
    download — so the spec's "static ripgrep" is met with **no deviation**.
    `prepareHarnessHelpers(home)` hard-links (or copies) it to
    `<home>/helpers/rg` and writes `<home>/helpers/profile.sh`; the directory is
    bind-mounted **read-only** at `/usr/local/lib/pat-a-mat/bin` (first on the
    Container's `PATH`, `CONTAINER_PATH`) and `profile.sh` at
    `/etc/profile.d/zz-pat-a-mat-helpers.sh` (a login shell rebuilds `PATH` from
    `/etc/profile`, and the `bash` tool runs `bash -l`). `PAT_A_MAT_HELPERS=none`
    (documented seam) turns them off. The `grep` tool now probes by **running**
    `rg --version` (not `command -v`), so an `rg` that cannot start falls back to
    the daemon-side walker; both paths are asserted (a hidden file: ripgrep
    skips it, the walker finds it).
  - **Nested rootless Podman works on this host**, without `--privileged`:
    `NESTED_PODMAN_ARGS` = `--device /dev/fuse --security-opt unmask=ALL
    --cap-add SYS_ADMIN --cap-add NET_ADMIN` plus a read-only `containers.conf`
    drop-in at `/etc/containers/containers.conf.d/99-pat-a-mat-nested.conf`
    holding `[containers] cgroups = "disabled"`. Each flag answers a measured
    kernel/runtime failure (see `docs/v2/api.md` → "Nested rootless Podman").
    `HostConfig.Privileged` is false and asserted. With the flag off **nothing**
    is added, so the same image cannot run a Container. The Environment image
    needs Podman + `fuse-overlayfs` + `nftables` in it.
  - **For 09 (Secrets):** per-exec environment variables go in
    `Container.exec(argv, {env})` → `podman exec --env KEY=VALUE`; the Container's
    own `--env` set is `CONTAINER_ENV` (`HOME=/scratch`, `TERM=dumb`) plus
    `PATH=${CONTAINER_PATH}` when the helpers are mounted — merge Secrets into the
    **exec** env, never into `CONTAINER_ENV`, and never into a Container that
    outlives the grant. `ContainerSpec` now carries `helpers`, `caches` and
    `nestedPodman`; `containerMounts(spec)` is the single mount list.
  - **For 10 (skills):** the same helper-directory mechanism (a read-only bind
    into every Container, or into the Agent's own view) is the cheapest place to
    put installed skills; `prepareHarnessHelpers` is where a second helper goes.
    Note that a *write* by an Agent into a read-only helper mount fails (tested).
  - **For 11:** new `#/environments` page (`EnvironmentsView`), nav
    `nav-environments`, test ids `environment` (+`data-environment-id`),
    `environment-built`, `new-environment`, `environment-id`, `environment-name`,
    `environment-description`, `environment-dockerfile`,
    `environment-cache-paths`, `environment-nested-podman`, `save-environment`,
    `delete-environment`, `build-environment`, `environment-build-force`,
    `environment-build-log` (`<pre>`), `environment-status`,
    `environment-image`, `environment-notice`, `environment-error`; the launch
    form gained `launch-environment` (`launch-prompt`/`launch-provider`/
    `launch-model` unchanged, so the existing browser tests pass untouched). The
    build log is read with `fetch` + `ReadableStream` (`buildEnvironment` in
    `web/src/api.ts`), which is the piece ticket 11 may replace with a WebSocket
    event; the Environment page does **not** poll.
  - **For 12 (container lifecycle):** a stopped Container must be restarted with
    the **same** spec: `ContainerSpec.caches` points at cache views that live
    until the Agent finishes, `helpers` at `<home>/helpers`, `nestedPodman` at
    `<home>/environments/nested-podman.conf` — all stable paths. `setSandboxHost`
    must be followed by `ensureCacheMountPoints(host, cachePaths)` (the Factory
    does it in `#pointSandboxAt`), because the new view has no mount points yet.
    Do not stop a Container while a cache view is being unmounted.
  - **For 13/14 (usage, disk, retention):** Cache dirs (`sessions/<id>/caches`)
    and helper copies (`helpers/`, 5.7 MB per data dir) are **not** counted by
    `SandboxStore.usage()`; the Environment images
    (`localhost/pat-a-mat/env:<hash>`) are never pruned (deleting an Environment
    keeps its image, and two Environments with the same Dockerfile share one) —
    ticket 14 should prune env images no Environment record and no Session
    refers to (`sessions.image` holds the tag a Session ran in). `archive()`
    leaves `environments/` and `helpers/` alone. `flatten` still peaks at ~2×
    the final tree.
  - **For 15/16 (CLI):** `POST /api/sessions` takes `environment`; the CLI wants
    `--environment <id>`. Error codes to print: `unknown_environment`,
    `environment_not_built` (both 400). Environments: `GET/POST
    /api/environments`, `GET/PUT|PATCH/DELETE /api/environments/{id}`, `POST
    /api/environments/{id}/build` (body `{force?}`, answer `text/plain`
    streamed): the CLI can print that body to stdout verbatim.
  - **For 18 (Agent definitions, Slots):** the Environment is per **Session**
    today; per-Slot Environments need `ContainerSpec`/`#openAgent` to take one
    Environment per Slot (`#openAgent` already receives `environment` as a
    parameter, and the cache overlays are opened per Agent), plus a
    `session.environments` map instead of the single `sessions.environment`
    column. `systemPromptFor(rolePrompt, environment)` is the seam for the Agent
    definition's own prompt.
  - **For 20/21:** a Subagent's Container can reuse the parent Session's
    `SessionCaches` with a per-Agent slot name (`caches.openAgent(<agentId>)`);
    Cache paths are already excluded from Integration Conflicts through the
    `exclude` predicate (`isDerivedPath`), which is where 21's `.gitignore`
    predicate joins in.
  - **For 26 (context window):** the Environment description is part of the
    system prompt, so compaction must keep the leading system message (it
    already does).
  - **Test helpers added:** `test/helpers/nested.ts`
    (`ensureNestedBaseImage`, `ensureHelloWorldTar`, `NESTED_BASE_IMAGE`,
    `INNER_HELLO_WORLD_TAR`), `flattenedEntries` in `test/helpers/sandbox.ts`.
  - **Test-cost note:** the global setup now also builds the nested-Podman base
    image (`localhost/pat-a-mat/nested-base:1`: `debian:stable-slim` +
    `apt-get install podman fuse-overlayfs nftables` + the saved
    `hello-world` tar) once per run, serially, and the test itself never touches
    the network. That costs ~15 s on the first run of a clone (the image is
    removed by the teardown, so every run pays it). The two nested tests take
    ~10–17 s each because a Container of that ~270 MB image is slow to start.
  - **Fixed on the way:** `test/dashboard-providers.test.ts` waited for "the
    Provider choice to be filled" with `count(options) >= 1`, which the
    always-present "(no Provider configured)" placeholder satisfies; it now
    waits for `option[value="faux"]`.

- **09 (read before 10, 11, 12, 14, 15, 16, 18, 20/21, 30, R1; the API is in
  `docs/v2/api.md` → "Secrets (ticket 09)"):**
  Named Secrets are in: stored in the owner-only secrets file, listed and
  managed in the Dashboard, granted per Session at launch, injected into that
  Session's tool execs only, and their literal values redacted from all tool
  output before it is stored, sent to the LLM or shown anywhere. `npm test` =
  **180 tests** (14 new: 7 `test/secrets-redact.test.ts`, 2
  `test/secrets-api.test.ts`, 4 `test/secrets-e2e.test.ts`, 1
  `test/dashboard-secrets.test.ts`), 148 s on a host at load ~3 (2m31 wall,
  including the ~18 s of the new end-to-end file); `cd v1 && npm test` still
  229. **No existing test was changed.**
  - **Where the code is:** `src/secrets/service.ts` (`SecretsService`: the
    named Secrets, their validation, metadata and `redactAll`),
    `src/secrets/redact.ts` (`Redactor`, `redactionMarker`, `SecretValue`),
    `src/secrets/exec-env.ts` (`containerWithSecretEnv`, `secretEnvOf`),
    `SecretFile.entries()` (one read of the whole file),
    `Container.exec(argv, { env })` (`src/container/types.ts`,
    `src/container/podman.ts`), the redacting tools in `src/tools/generic.ts`,
    the redacting `TranscriptWriter` (`src/transcripts/transcript.ts`), the
    routes in `src/daemon/server.ts` (`handleSecrets`),
    `web/src/views/SecretsView.tsx`, store migration 6
    (`SCHEMA_VERSION` **6**: `sessions.secrets` + a `secret_meta` table).
  - **The name is the environment variable.** A Secret named `OPENALEX_KEY` is
    injected as `OPENALEX_KEY`; `Secret.envVar` reports it (today: the name
    itself). Names match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; the Factory's own
    (`PATH`, `HOME`, `TERM`, `HOSTNAME`, `PWD`, `OLDPWD`, `USER`, `LOGNAME`,
    `SHELL`, `IFS`, `ENV`, `BASH_ENV`, `LD_PRELOAD`, `LD_LIBRARY_PATH`,
    `container`), Podman's client variables (`CONTAINER_HOST`,
    `CONTAINER_CONNECTION`, `CONTAINER_SSHKEY`, `CONTAINERS_CONF`,
    `REGISTRY_AUTH_FILE`) and anything under `PAT_A_MAT_` are refused. A value must be
    **8 to 8192 characters** with no control characters — the minimum exists so
    that a trivial value cannot blank out all tool output.
  - **The API never returns a value — not even masked.** `Secret` is
    `{ name, envVar, createdAt, updatedAt }`. `POST /api/secrets` creates
    (`409 already_exists` on a duplicate), `PUT /api/secrets/{name}` replaces
    the value (`404` when there is no such Secret), `DELETE` removes it
    (`204`), `GET /api/secrets` and `GET /api/secrets/{name}` return metadata.
    Timestamps live in SQLite (`secret_meta`: name + two times); the value only
    ever lives in `<data dir>/secrets.json` under `secret/<NAME>`.
  - **A grant is a name on the Session.** `LaunchSessionRequest.secrets` →
    `Session.secrets` (stored as JSON in `sessions.secrets`). A name that is
    not a stored Secret is `400 unknown_secret`, checked **before** any
    Session, Sandbox or upload is created; a malformed name is
    `400 invalid_request`; a duplicate name is granted once.
  - **Injection is per exec, by `podman exec --env NAME`.** The value travels
    in the `podman` client process's environment (the daemon sets it for that
    one exec), so it is **never on a command line** (`ps`,
    `/proc/<pid>/cmdline`), never in `podman inspect` / `Config.Env`, never in
    `/proc/1/environ`, and never in a file. `Container.exec(argv, { env })` is
    the seam; `ContainerSpec` still has no secret field, and
    `CONTAINER_ENV` + the helper `PATH` are unchanged. **Every generic tool**
    gets the env (`bash`, `read_file`, `list_dir`, `grep`'s ripgrep exec,
    `write_file`, `edit_file`, `read_image`) because the Factory wraps the
    Container (`containerWithSecretEnv`) rather than changing the tools; the
    daemon-side grep walker runs in the daemon and has no env of its own.
  - **Values are resolved per tool call** from the secrets file, keyed by the
    Session's granted names (and the parsed file is cached by size+mtime), so a
    replaced value applies to the next exec, a deleted Secret stops being
    injected, and `Factory.recover` re-injects exactly the names on the row.
    A Session granted a Secret that is deleted keeps the **name** in
    `Session.secrets`; there is simply no variable for it any more.
  - **Redaction:** `[REDACTED:<NAME>]`, applied to the **raw** tool output
    before any cut — `truncateMiddle` for `bash`, `formatLineRange` for
    `read_file`, `clip` for a `grep` match, and `Redactor.capped()` for output
    the Container runtime already capped by bytes (it drops the last
    `maxLength - 1` chars, longer than any fragment a byte cap can leave).
    Then `TranscriptWriter` redacts every message before writing it (the
    single path into the transcript), and the daemon's `log`, its API error
    bodies and a Session's `error` field pass the redactor of **all** stored
    Secrets. The matcher is the literal value, case-sensitive, longest first.
  - **Not redacted, on purpose (documented residual channels):** a value the
    Agent transforms (split, base64, hashed, escaped); a value written into a
    file inside the Sandbox (it stays in the Sandbox and its export); a file
    *name* holding the value (it shows up in the Sandbox store's change list,
    `store.json`); a value the Operator pastes into the prompt, which reaches
    the model as the task text even though the stored transcript redacts it.
    Inside a granted exec, `env` shows `NAME=[REDACTED:NAME]`, so an Agent can
    see that the variable exists.
  - **For 11 (Dashboard):** new page at `#/secrets` (`SecretsView`), nav
    `nav-secrets`; test ids `secrets-warning`, `new-secret-name`,
    `new-secret-value`, `create-secret`, `secret` (+`data-secret-name`),
    `secret-name`, `secret-variable`, `secret-replace-value`,
    `save-secret-value`, `delete-secret`, `secrets-error`, `secrets-notice`,
    `secrets-empty`. The launch form gained a `launch-secrets` fieldset with
    `launch-secrets-warning` (the prominent grant warning, shown whenever a
    Secret can be granted), `launch-secret` checkboxes
    (`data-secret-name`) and `launch-secrets-empty`; the Session page shows
    `session-secrets` with `session-secret` items. **The value fields are
    write-only and cleared on save** — keep it that way in the three-level
    Dashboard: no API route can send a value, so never pre-fill one.
  - **For 12 (Container lifecycle):** nothing to carry across a Container
    restart — grants are per exec, so a restarted Container gets them on its
    next exec like any other.
  - **For 14 (disk & retention):** `secrets.json` (with the Provider keys) is
    not part of any Session and is never archived; a value an Agent copied into
    its Sandbox leaves with the Sandbox's export/archive — that is the Agent's
    own workspace. `secret_meta` rows are removed when a Secret is deleted.
  - **For 15 (Notifications):** an SMTP password is just another named Secret
    (`SMTP_PASSWORD`): `factory.secrets.create({name, value})` /
    `factory.secrets.values(["SMTP_PASSWORD"])`. It is **not** a grant — the
    notification path reads the value directly. Because `redactAll` covers
    every stored Secret, a mail-transport error that echoes the password is
    already redacted in the log; redact it in anything you send the Operator.
  - **For 16 (CLI):** `GET/POST /api/secrets`, `GET/PUT/DELETE
    /api/secrets/{name}`; the launch body's `secrets` is an array of names.
    Error codes to print: `unknown_secret`, `invalid_secret`. Never print a
    value: no response carries one.
  - **For 18/20/21 (Agent definitions, Subagents):** grants are Session-wide
    and applied where an Agent's tools are built (`Factory.#openAgent`), so a
    Subagent spawned from the same Session inherits them with no extra work —
    **keep `containerWithSecretEnv` + the `redact` option on every new Agent's
    tools**, and do not move the environment into `ContainerSpec`.
  - **For 30 (Git identity, Projects):** a GitHub token is a named Secret
    (`GITHUB_TOKEN` / `GH_TOKEN`). The **clone** runs on the host before any
    Container exists, so it cannot use a grant: read the value with
    `factory.secrets.values(["GITHUB_TOKEN"])` and hand it to
    `SourceOptions.credentials` (`env`, `config`) in `src/sandbox/sources.ts`.
    Inside a Container, the credential helper of ticket 30 gets the value from
    the same per-exec `env`.
  - **Fixed the pre-existing races in ticket 05's test file.** Four tests of
    `test/provider-limits.test.ts` use a slow faux turn as the window in which a
    second Session must overlap, queue or be aborted (`slowSubmit(500)`,
    `(400)`, `(700)`, `(1200)`). Full runs of this ticket failed three of them
    at one point or another: on a loaded host a launch (HTTP + Session row +
    Sandbox create + first request) can take most of a second, so the holder's
    turn ends before the other Session ever reaches the limiter (measured on an
    idle host: ~200 ms of the 700 ms window used). Those four turns are now
    1500 / 1200 / 1500 / 2000 ms, each with a comment saying why. **No
    assertion changed** (the span check still only needs 400 ms, the ordering
    checks compare timestamps) — only the window the test gives itself. The
    hardening T05's notes asked R1 for, done here because a 50 %-flaky
    `npm test` would hide a real regression. `test/secrets-e2e.test.ts` is the
    new slow file (~18 s).

- **10 (read before 11, 12, 14, 15, 16, 18, 20/21, 30, R1; the API is in
  `docs/v2/api.md` → "Skills (ticket 10)"):**
  The Skill library is in: local skill folders and skills.sh installs (through
  the `skills` CLI on the host) into `<data dir>/skills/<name>`, SQLite
  metadata with pins, a per-Session read-only `/skills` view mounted in every
  Agent's Container and listed in its system prompt, and the
  `propose_skill_install` → `reviewer_skill_review` →
  `approve_skill_install`/`reject_skill_install` runtime path. `npm test` =
  **200 tests** (20 new: 9 `test/skills-unit.test.ts`, 5
  `test/skills-api.test.ts`, 5 `test/skills-e2e.test.ts`, 1
  `test/dashboard-skills.test.ts`), **199 existing + 1 updated assertion**
  (`test/session-e2e.test.ts` now expects `Legal control tools for you now:
  submit_result, propose_skill_install.` because the worker's legal list grew);
  `cd v1 && npm test` still 229. No test touches the network. Full `npm test`
  runs took ~232 s on a quieter host and ~353–379 s under load (~5); the new
  `test/skills-e2e.test.ts` is ~10 s and `test/dashboard-skills.test.ts` ~1.3 s
  of test time (plus the global setup/teardown).
  - **Where the code is:** `src/skills/skill-files.ts` (`parseSkillFrontmatter`,
    `copySkillFolder`, `readSkillFolder`, `hashSkillFolder`, `isValidSkillName`,
    `SKILL_LIMITS`, `SkillListing`), `src/skills/cli.ts` (`createSkillsCli`,
    `skillsAddArgs`, `skillsCliCommand`, `skillsCliEnv`, `parseSkillsCliJson`,
    `installedFromCliOutput`, `readSkillsLock`, `SKILLS_CLI_PACKAGE =
    "skills@1.11.0"`), `src/skills/service.ts` (`SkillsService`,
    `sessionSkillsDir`, `skillLibraryRoot`, `sweepSessionSkillDirs`),
    `src/sessions/environment-prompt.ts` (`skillsSection`, `systemPromptFor`'s
    third argument), `src/sessions/control-tools.ts`
    (`BindControlToolsOptions.validateTool`), `src/sessions/one-shot.ts` (the
    three control tools, `reviewerSkillProposalMessage`,
    `skillApprovedMessage`, `skillInstallFailedMessage`,
    `skillRejectedMessage`, `skillProposalOf`, `stringParam`),
    `src/sessions/manager.ts` (`#run`'s new loop, `runSkillReview`,
    `#validateSkillProposal`, `#installSkillForSession`),
    `src/container/types.ts` (`SKILLS_MOUNT = "/skills"`, `ContainerSpec.skills`
    mounted read-only, `ContainerView.skills`), `src/tools/paths.ts`
    (`SKILLS_DIR`), `src/tools/generic.ts` (`refuseSkillsWrite`),
    `src/daemon/server.ts` (`handleSkills`), store migration 7
    (`SCHEMA_VERSION` **7**: `skills` table and `sessions.skills` JSON),
    `web/src/views/SkillsView.tsx`.
  - **Data layout:** `<data dir>/skills/<name>/` is the library copy of a
    skill's files; `<data dir>/sessions/<sessionId>/skills/<name>/` is a
    Session's copy (bind-mounted read-only at `/skills` in every Agent's
    Container). The CLI runs in `<data dir>/tmp/skill-install-<rand>`, removed
    after every attempt (success or failure). The library is not counted by
    `SandboxStore.usage()` and `archive()` leaves it alone.
  - **API:** `GET /api/skills` → `{skills}`; `POST /api/skills`
    `InstallSkillRequest { source: {kind:"local", path} | {kind:"skills.sh",
    ref, skill?}, pin?, repin? }` → 201 `Skill`; `GET /api/skills/{name}`;
    `DELETE /api/skills/{name}` (204); `PUT /api/skills/{name}/pin`
    `{pinned}`. New error codes: `400 unknown_skill` (launch),
    `400 invalid_skill`, `409 skill_pinned`, `502 skill_install_failed`,
    `503 skills_cli_unavailable`. `LaunchSessionRequest.skills` is an array of
    skill names; `Session.skills` is `[{name, contentHash}]`. `Skill.source`
    already has a `"bundled"` kind (nothing creates one yet; ticket 30).
  - **For 11 (Dashboard):** new `#/skills` page (`SkillsView`), nav
    `nav-skills`; test ids: `skill` (`data-skill-name`), `skill-name`,
    `skill-description`, `skill-source`, `skill-version`, `skill-pinned`,
    `pin-skill`, `remove-skill`, `skill-from-ref`, `skill-from-skill`,
    `skill-pin-on-install`, `install-skill-registry`, `skill-local-path`,
    `add-local-skill`, `skills-error`, `skills-notice`, `skills-empty`. The
    launch form gained `launch-skills` (a `<select multiple>` of library
    names) and `launch-skills-empty`; `Session.skills` is in
    `web/src/api.ts`. The new status `reviewer_skill_review` has badge style
    `.status-reviewer_skill_review`. `SessionView` does **not** show the
    Session's skills yet (the Session page's `session-skills` is still to do).
  - **For 12 (Container lifecycle):** the `/skills` mount is the stable host
    path `<data dir>/sessions/<sessionId>/skills`; a Container restarted with
    the same spec keeps it, and because it is a bind mount by path a skill
    added there while the Container runs appears inside at once (no restart).
    Do not remove that directory until the Session's Containers are gone
    (the run disposes Containers before removing the view).
  - **For 14 (disk & retention):** `<data dir>/skills` (library copies) and
    `<data dir>/sessions/<id>/skills` are **not** counted by
    `SandboxStore.usage()` and `archive()` never touches the library.
    Per-Session views are removed when a Session ends, aborts, or fails to
    resume, and swept for every Session not being resumed at startup
    (`sweepSessionSkillDirs` in `Factory.recover`). `<data dir>/tmp` should be
    empty; 14 can prune it if a crash leaves a `skill-install-*` dir.
  - **For 15/16 (CLI):** launch `--skill <name>` (repeatable) maps to
    `skills: string[]`; library commands map to `GET/POST /api/skills`,
    `GET/DELETE /api/skills/{name}`, `PUT /api/skills/{name}/pin`. Print:
    `unknown_skill`, `invalid_skill`, `skill_pinned`, `skill_install_failed`,
    `skills_cli_unavailable`. `ref`/`skill` values starting with `-` are
    `invalid_request`.
  - **For 18 (Agent definitions, Slots; the state-machine additions to
    re-express on the generic engine):**
    - Worker legal control tools are now `[submit_result,
      propose_skill_install]`; a new session status `reviewer_skill_review`
      has reviewer legal tools `[approve_skill_install,
      reject_skill_install]`; new transcript purposes `skill-review`,
      `skill-approved`, `skill-rejected`. The `#run` loop keeps three
      counters (worker handoffs = submissions + proposals, skill-review
      verdicts, result submissions) and derives each phase's opening from the
      previous one, which is what makes restart replay land in the same phase.
    - `BindControlToolsOptions.validateTool(tool, params) → reason | null` is
      the Workflow-level check of an otherwise legal call: a non-null reason
      returns the same `Correction:` error result and changes nothing. (A
      value failing the tool's typebox parameter schema — e.g. a malformed
      skill name — is refused by pi-core's argument validation with
      `Validation failed for tool "…"` before `execute`, and also changes
      nothing.)
    - A skill-review phase needs a valid `/sandbox` even before any Checkpoint
      exists: `runSkillReview` gives the reviewer a throw-away Overlay with
      the fixed id `skillreview`, discarded with the reviewer's Container at
      the end of the phase. A verdict already in the reviewer's transcript is
      replayed by `#phase` without opening the Overlay. Installing a skill is
      idempotent on replay.
    - Agent definitions' default skills should use `SkillListing` /
      `skillsSection` (the `## Skills` format) and copy into the Session's
      view the same way. Per-Slot skills do not exist yet: `Session.skills` is
      Session-wide, like Secrets grants.
  - **For 20/21 (Subagents):** the `/skills` view and its prompt listing are
    Session-wide like Secrets grants: give every Subagent's Container the same
    `skills: { host: sessionSkillsDir(...) }` and the same listing in its
    system prompt; a skill approved at runtime is visible to already-running
    Subagents at once (bind mount), though their prompt is only updated by
    the Factory message. No per-Subagent skills directory is needed.
  - **For 30 (Git identity, Projects, bundled `github` skill):** the schema
    has `SkillSourceKind = "bundled"`, but the library has no way to insert a
    bundled skill yet. Reuse `SkillsService.#commit` (or add e.g.
    `installBundled(name, folder, description)`) to copy the bundled files
    into `<data dir>/skills/<name>` with `source.kind = "bundled"`, then
    auto-attach it to a Session with an identity by appending it to the
    Session's skills at launch (and copying it to the per-Session view) or by
    the equivalent of a runtime install before the Agents start.
  - **Gotchas:** a worker turn with tool calls continues within the same
    phase (the model is asked again with the tool results), so a nudge only
    comes after a turn with no tool calls at all — scripts that go straight
    from a tool-call turn to a control-tool turn get no nudge. `read_file`,
    `list_dir`, `grep`, `read_image` and `bash` all reach `/skills`;
    `write_file`/`edit_file` refuse it with a clear error and `bash` writes
    fail on the read-only mount (`Read-only file system`). The skills listing
    is part of the system prompt recorded at launch: a skill installed at
    runtime is announced by the Factory message, not by a changed prompt, and
    a recovered conversation keeps its original system prompt.
  - **Fixed a pre-existing race in ticket 08's `EnvironmentsView`.** Its
    "open the first Environment" effect ran again whenever `draft.id` became
    `null`, i.e. right after clicking `new-environment`, and closed the
    new-Environment form (in the browser test, `environment-id` was filled in
    the window before the effect reset the form; under load that window was
    lost and `test/dashboard-environments.test.ts` timed out). An
    `openedFirst` ref now runs that effect once on the first load. No test
    assertion changed.
  - **Test helpers:** `test/helpers/skills.ts` (`writeSkill`,
    `makeSkillFolder`, `writeFakeSkillsCli`, `readFakeSkillsCalls`). The fake
    `skills` CLI (a Node shebang script) logs its argv/cwd and installs
    `--skill`/ref-named skills into `<cwd>/.claude/skills/<name>` plus a
    `skills-lock.json`; special refs drive failures: `fail/repo` (exit 1),
    `empty/repo` (`[]`), `badjson/repo`, `outside/repo` (path `/etc`),
    `multi/repo` (two skills), `badfront/repo` (SKILL.md without a
    description), `slow/repo` (5 s, for the timeout test).
  - **skills.sh exercised once (network, not in tests):** through the daemon
    API on this host, `POST /api/skills` with
    `{"source":{"kind":"skills.sh","ref":"anthropics/skills","skill":"brand-guidelines"}}`
    ran `npx -y skills@1.11.0 add anthropics/skills --skill brand-guidelines
    -y --copy --agent claude-code --json --no-telemetry` (no `skills` binary
    on PATH, so the npx fallback), took ~2.6 s and answered 201:
    `version: c82f95bc9d46711013adb11f692bcd915f559ce0` (the `commit` from
    the CLI's `skills-lock.json`), `contentHash:
    9652358bf74ba6f06e9869b444cec611ab5112070954857659fd5936c069276e`,
    source `{kind:"skills.sh", ref:"anthropics/skills", skill:"brand-guidelines"}`.
    The library copy held `SKILL.md` + `LICENSE.txt`.

- **11 (read before 12, 13, 14, 15, 16, 18, 19, 20, 21, 31, R1; the API is in
  `docs/v2/api.md` → "Live events: one WebSocket per client" and the transcript
  endpoint, the decision in `docs/adr/0005-dashboard-live-events-and-cursor-paging.md`):**

  - **Where the code is.**
    - `src/daemon/events.ts`: `EventHub` (implements `FactoryEventSink`: `sessionChanged(session)`, `transcriptEntry(entry)`, `transcriptDelta(delta)`), `EventConnection` (auth, subscriptions, per-connection event `seq`, bounded queue + resync + dead-client close) and the `ConnectionSink` abstraction; `src/daemon/ws-sink.ts` adapts a `ws` WebSocket (`ws@8.23.4`, new root dependency; `@types/ws` is a dev dependency). `EventHubOptions` has `authTimeoutMs` (default 5000), `maxQueuedFrames` (256), `maxQueuedBytes` (1 MiB), `maxBufferedBytes` (1 MiB), `drainPollMs` (10), `maxCongestedMs` (30 s).
    - `src/daemon/server.ts`: the upgrade handler for `/api/events` (`noServer: true`, `maxPayload` 64 KiB), a plain HTTP GET there is `401`/`426 upgrade_required`, and `closeAll(1001)` on daemon shutdown. `DaemonOptions.wsAuthTimeoutMs` lets an in-process daemon shorten the auth timeout (the spawned daemon uses 5 s).
    - `src/daemon/store.ts`: `FactoryStore.setChangeListener((sessionId) => …)` fires after `createSession`, `createAgent`, `setSessionStatus`, `setSessionPaused`, `setSessionSkills` and `setAgentStatus`. `Factory` (with `options.events` set) turns every one into a `session` event with the fresh `Session` record; without `events` the listener is not installed (existing Factory tests are untouched).
    - `src/sessions/manager.ts`: `FactoryOptions.events`; `#openAgent` publishes `transcriptEntry` for every `transcript.append` (including the `Interrupted:` result appended while reopening an Agent) and passes `onDelta` to `AgentRuntime.open`; `Factory.transcript(sessionId, slot, { after?, before?, limit? })` now parses `before` and clamps `limit`; `MAX_TRANSCRIPT_PAGE = 500`, `DEFAULT_TRANSCRIPT_PAGE = 200` are imported from `src/transcripts/transcript.ts` and re-exported from the manager.
    - `src/runtime/types.ts` + `src/runtime/pi-agent-runtime.ts`: `OpenConversationOptions.onDelta?: (delta: StreamDelta) => void` with `StreamDelta = { phase: "start"|"delta"|"reset"; field?: "text"|"thinking"; text?: string }`; fed by pi `message_start` (assistant) and `message_update` (`text_delta` / `thinking_delta`); `reset` on the refused-request branch. `toolcall_*` deltas are not forwarded (the finalized entry carries them). Partials are never recorded.
    - `src/models/faux.ts`: the faux script gained an optional top-level `"tokensPerSecond"` (a positive number) passed to pi-ai's `fauxProvider`, so the faux Provider paces its chunks and a test can watch partial tokens arrive over time. Without it chunks burst as before.
    - `src/transcripts/transcript.ts`: `readTranscript` is now a cursor pager over a per-file **line-offset index** (in-memory, `MAX_INDEXED_TRANSCRIPTS = 128`, keyed by absolute path and validated by inode + size + mtimeNs). The same inode/size/mtime reuses the index; a larger size on the same inode scans only the bytes after `validBytes`; a smaller file (truncation), a different inode (replacement) or same size + different mtime (in-place rewrite) re-indexes from 0. `readTranscript(file, { after?, before?, limit?, agentId?, slot? })` (both cursors is an Error); `MAX_TRANSCRIPT_PAGE = 500`, `DEFAULT_TRANSCRIPT_PAGE = 200`; `transcriptIndexStats()` (`scans`, `incrementalScans`, `bytesScanned`, `cacheHits`) and `resetTranscriptIndex()` are exported for tests. A page seeks to the line offsets and parses only its lines; if a line cannot be parsed the index is dropped and read once more.
    - `src/schema.ts`: `TranscriptPage` gained `prevCursor`, `hasMore`, `hasOlder`, `index`, `lastSeq` (keep `entries`, `nextCursor`, `total`); `EventView`, `EventClientMessage` (`auth` / `subscribe` / `unsubscribe`), `FactoryEvent` (`session`, `transcript.entry`, `transcript.delta`), `EventServerMessage` (`auth.ok`, `subscribed`, `unsubscribed`, `event` with connection `seq`, `resync` with `lastSeq`, `error`), plus the named event schemas.
    - Dashboard: `web/src/events.ts` (`EventClient`: one socket, first-frame `auth`, resubscribes all wanted views after `auth.ok`, reconnects with 0.4 s doubling to 4 s, emits `resync` on reconnect / `resync` frame / `seq` gap; `useEventView(client, view, onEvent, onResync)` hooks a view), `web/src/views/SessionControls.tsx` (status + paused badges, `session-secrets`/`session-secret`, pause/resume/abort/final-approval/export-session — shared by the Session page and the transcript page), `web/src/views/TaskTree.tsx` (`taskTreeOf(session)` + renderer; the extension point for T19/T20), rewritten `SessionsView` (the **factory overview**, subscribes `{kind:"overview"}`), `SessionView` (subscribes `{kind:"session", sessionId}`), `TranscriptView` (subscribes `{kind:"transcript", sessionId, slot}`; TanStack Virtual, `@tanstack/react-virtual@3.15.4` is a new root dependency), `web/src/App.tsx` (one `EventClient` per unlocked page, `connection-status` element, one-shot routing). **No Dashboard view polls any more**: `SessionsView`, `SessionView` and `TranscriptView` fetch once over REST and then follow the socket; Providers, Environments, Secrets, Skills and Settings were already fetch-once.
    - **Routes:** unchanged hashes: `#/` (overview), `#/sessions/<id>` (Session page), `#/sessions/<id>/agents/<slot>` (transcript), `#/providers`, `#/secrets`, `#/environments`, `#/skills`, `#/settings`. `App.openSession(session)` sends a `one-shot` Session straight to `#/sessions/<id>/agents/<slot>` (launch form and overview row alike); the slot is `primaryAgentSlot(session)` — the agent that is `working`/`queued`, else the first slot. A direct `#/sessions/<id>` still renders the Session page for every workflow (it is the deep link, and it is the page T19/T20 use); the transcript page shows no `open-session-page` link for a one-shot Session. Existing dashboard tests needed **no assertion changes**: launch lands on the transcript, which now carries `session-status`, `session-paused`, `give-final-approval` / `pause-session` / `resume-session` / `abort-session` / `export-session`, `session-secrets` and the Agent tabs `agent-link-<slot>`.
  - **New test ids:** `connection-status` (`data-status` = `connecting` | `live` | `reconnecting`), `open-session` (overview row link), `session-progress`, `session-active-agents`, `session-cost`, `session-disk` (both placeholders show `—` with "not tracked yet"), `back-to-overview`, `open-session-page` (non-one-shot transcripts only), `session-page-skipped-note`, `task-tree`, `task-tree-root` (`data-workflow`), `task-node` (`data-task-node`, `data-slot`), `plans`, `plans-empty`, `reviews`, `review-summary`, `agent-tabs`, `agent-link-<slot>` (transcript page: Agent tab with `data-active`; Session page: tree link), `transcript-window` (`data-loaded`, `data-first-seq`, `data-last-seq`, `data-has-older`), `transcript-entry` now carries `data-seq`, `transcript-partial` (the streaming message, `data-role="assistant"`), `transcript-range`, `loading-older`.
  - **For 12 (Container lifecycle):** publish lifecycle changes either as `session` events (a Container start/stop changes nothing on the Session record today — add the fact to `Session.agents[]` or a new field and the existing `store` listener will carry it) or as a new `FactoryEvent` kind in `EventHub`; match it to the owning `sessionId`/`slot` in `EventConnection.#matches` and add subscription coverage in `docs/v2/api.md`. Agent statuses (`idle`/`queued`/`working`/`done`/`failed`) already stream on `session` events; a stopped-but-waiting Agent will need its own status in `AgentStatus`.
  - **For 13 (Usage and cost):** replace the `session-cost` placeholder in `SessionsView` (`—` + "not tracked yet") with the Session's cost; to stream it, add the cost field to the `Session` event or a `usage` event kind, and a `session` view subscriber already gets it. The overview placeholder is in `web/src/views/SessionsView.tsx` (`data-testid="session-cost"`).
  - **For 14 (Disk and retention):** replace the `session-disk` placeholder the same way; a disk-guard event is a new `FactoryEvent` kind (subscribe to `overview` or a new view). `Session` events do not carry Layer usage today.
  - **For 15 (Notifications):** the Dashboard's browser notifications can subscribe to `overview` (or a dedicated view) and watch `session` events for `awaiting_final_approval` / `failed` / `completed` — but a "blocked" event (disk guard, token budget) should be its own `FactoryEvent` kind matched to every Dashboard socket. Do not reuse `transcript.delta` for notifications.
  - **For 16 (CLI):** the CLI is REST-only. Use `GET …/transcript?after=<seq>&limit=<n>` (cap 500) to page; `before=` exists for tail-like reads (learn `lastSeq` from any page first). The WebSocket is browser-facing; a CLI that wants live events can open `/api/events` with the same first-frame auth (Node 22+ has a global `WebSocket`, but the token is in the frame, not a header).
  - **For 18/19/20/21 (session page extension points):**
    - `web/src/views/TaskTree.tsx`: `taskTreeOf(session)` returns `TaskNode[]` (`{ id, label, detail?, status?, updatedAt?, slot?, children[] }`); render `children` recursively when Subagents arrive (today's renderer shows child labels only, extend it there). Keep `agent-link-<slot>` and `agent-status-<slot>` test ids for Agent nodes.
    - `web/src/views/SessionView.tsx`: the `plans` section (`plans-empty` today) and the `reviews` section (`review-summary`, `reviewSummary(session)` in `web/src/format.ts`) are where Plans and review rounds go; `Session` has no plans/reviews fields yet — add them to `Session` (or a `plan` event kind on the socket) and the existing `session` view subscription carries them.
    - One-shot keeps skipping the session page: `skipsSessionPage(workflow)` in `web/src/format.ts` returns `workflow === "one-shot"`; planned/multi-task return false, so `openSession` routes to the Session page automatically.
    - `maxRenderedRows`/virtualizer: `TranscriptView` keeps `PAGE_SIZE = 200` and `CATCH_UP_PAGE = 500`; a Subagent transcript is just another `{kind:"transcript", sessionId, slot}` subscription (slots are unique per Session today; `EventConnection.#matches` compares `sessionId` + `slot`).
  - **For 31 (GitHub watching):** a GitHub event should be a new `FactoryEvent` kind delivered to the `session` view / `transcript` view of the Agent it wakes (match on `sessionId`, and `slot` where relevant); `wait` (ticket 25) has its own event bus — keep that separate from the WebSocket hub (`src/daemon/events.ts` is only for Dashboard delivery).
  - **For R1:** the fixed-wait style in the new browser tests is `waitFor` polling locators/attributes; the 20k test prints its measurements via `t.diagnostic` + `console.log` (`20k transcript measurements: {…}`) and should stay under ~2 s on a quiet host (~10–30 s on a loaded one is still under thresholds). The 224-test suite took **212 s** with `--test-concurrency=2` on this host at load ~1–2.
  - **Test helpers added:** `test/helpers/seed.ts` — `seedCompletedSession(home, { id?, prompt?, status?, transcripts: [{ slot, role, count, text? }] })` writes a finished `one-shot` Session and JSONL transcripts with `FactoryStore` + `TranscriptWriter` into a temporary data directory before starting a daemon (no HTTP endpoint, no env hook, no Podman). `fillerText(seq)` is ~380 bytes.
  - **Gotchas:**
    - `EventConnection` is constructed with the hub's token and view lookup; a `subscribe` to a Session/Slot is checked against the factory at that moment (subscribe after the REST fetch, not before launch). `EventHub.attach(sink)` starts the auth timer — a fake sink in a unit test must `receive(auth)` or let the timer close it.
    - `EventConnection.#matches`: a `transcript` subscription also receives `session` events for its Session (the transcript page's status badge/controls). An `overview` subscription receives only `session` events. `transcript.entry`/`transcript.delta` go only to the exact `{sessionId, slot}` transcript subscription.
    - `TranscriptView`'s initial load is **two requests** (`after=0&limit=1` → `lastSeq`, then `before=lastSeq+1&limit=200`) plus a catch-up `after=<last seq>`; the one-entry page is tiny and the index build is server-side (~32 ms for 20k entries). A transcript edit/truncation detected by catch-up (`page.lastSeq < last held seq`) reloads the newest page.
    - The `transcript-window` scroll handler loads an older page when `scrollTop < 240`; `layoutEffect` uses `virtualizer.scrollToIndex(olderCount, { align: "start" })` to keep the reading position, and follows the bottom while `stickToBottomRef` is true (toggled by `onScroll` when >80 px from the bottom).
    - `EventClient.subscribe(view)` returns an unsubscribe; `useEventView` keys subscriptions by `viewKeyOf(view)` (kind + ids/slot) and keeps the handler in refs so a re-render does not resubscribe. In `App`, the `EventClient` is recreated only when the token or health changes.
    - `page.evaluate("(el) => …")` on a locator: a **string** argument is evaluated as an expression, so it is not called with the element (use `page.evaluate("document.querySelector(…).scrollTop = 0")` or a real function). This cost one timeout while writing the 20k test.
    - `window.waitForFunction` with DOM callbacks does not typecheck: the root `tsconfig.json` has no DOM lib, so browser tests must use `page.evaluate("…")` strings or `waitFor(...)` from Node.

- **12 (read before 13, 14, 15, 16, 18, 20, 21, 24, 25, R1; the API is in
  `docs/v2/api.md` → "Container lifecycle (ticket 12)" and the two human
  message endpoints; the Setting in "`GET /api/settings` and `PUT /api/settings`"):**

  - **Where the code is.** `src/sessions/idle.ts` (`IdleMonitor`: one timer for
    the Factory; `markIdle`, `clear`, `reconfigure`, `close`, `size`, `armed`,
    `graceMs`, `deadlineOf(sessionId, slot)`), `src/sessions/human.ts`
    (`humanMessageText`, `toHumanMessage`), `Factory.idle` (the monitor, for
    diagnostics/tests), `Factory.sendHumanMessage`/`humanMessages`,
    `#setAgentIdle`/`#setAgentIdleSlot`/`#stopIdleContainer`/`#hasLiveJobs`,
    `#pendingHumanMessage`, `#awaitFinalApproval`, `#runHumanTurn`,
    `#humanTurnView` in `src/sessions/manager.ts`; `SettingsService`
    (`container.idleGraceSeconds`, `idleGraceSeconds()`, `idleGraceMs()`,
    `options.onChange`), `src/schema.ts` (`ContainerState`, `AgentSummary.
    container`, `HumanMessage`, `HumanMessageRequest`,
    `HumanMessageListResponse`, `DEFAULT_IDLE_GRACE_SECONDS = 600`,
    `MIN_IDLE_GRACE_SECONDS = 0.1`, `MAX_IDLE_GRACE_SECONDS = 86400`,
    `TranscriptSource` += `operator`, `TranscriptPurpose` += `human`,
    `TranscriptEntry.humanMessageId?`), store migration 8 (`human_messages`
    table, `SCHEMA_VERSION` 8: `createHumanMessage`, `getHumanMessage`,
    `listHumanMessages`, `pendingHumanMessages`, `markHumanMessageDelivered`;
    ids `hmsg_<12 hex>`, `delivered_at` NULL while pending),
    `ManagedContainer` (`hasContainer`, `onChange`, `#removing` serialises a
    removal against the next start), routes in `src/daemon/server.ts`
    (`POST`/`GET /api/sessions/{id}/agents/{slot}/messages`), web: `api.ts`
    (`sendHumanMessage`, `AgentSummary.container`, `Settings.idleGraceSeconds`),
    `TaskTree.tsx`/`TranscriptView.tsx` (`agent-container-<slot>` badge with
    `data-container`), the "Message this Agent" form in `TranscriptView.tsx`
    (`human-message-text`, `send-human-message`), `SettingsView.tsx`
    (`idle-grace-seconds`).
  - **Idle definition.** An Agent is idle when no model request is in flight, no
    tool is executing, it is not `queued` for a Provider slot and it has no live
    Jobs. Implemented as: busy for the whole duration of a
    `conversation.send`/`continue` (`#phase`'s run loop and `#runHumanTurn`),
    except while parked at the pause gate (`beforeRequest` and
    `waitWhilePaused` mark the Agent idle while `gate.pass` waits) —
    `onWait`/`queued` stays busy. Between phases (e.g. `awaiting_final_approval`,
    the worker while the reviewer reviews) the Agent is idle. `#openAgent`
    marks a fresh Agent idle right away.
  - **Stop = remove.** `#stopIdleContainer` calls `agent.container.remove()`
    (`podman rm -f -t 0`) and keeps the `ContainerSpec`;
    `ManagedContainer.remove` serialises a removal against the next `exec`
    (`#removing`), so a wake that lands during a stop cannot get its new
    Container killed by the old `rm`. Every mount survives (Sandbox view,
    scratch, Notes, `/skills`, the Cache path views **and their upper
    directories** — a cache is discarded only when the Agent finishes, not at a
    stop); the Container's rootfs (incl. `/tmp`) and its processes do not.
    `ManagedContainer` calls `onChange` on start and after removal, and the
    Factory turns that into a `session` event — so `session` events now also
    fire on Container start/stop (they used to be store writes only).
  - **For 24 (Background Jobs):** hook in at `Factory.#hasLiveJobs(agent)`
    (returns `false` today; it is asked both when the grace ends — `isIdle` on
    the monitor entry — and in `#stopIdleContainer`). A Job outlives the turn
    that started it, so that check is the one that keeps a Container with a
    live Job alive.
  - **For 25 (`wait` and the event bus):** the wake seam is
    `RunningSession.wake` (a `() => void` that resolves the wait at
    `awaiting_final_approval`, called by `sendHumanMessage`, `resume`,
    `giveFinalApproval`, `abort` and `close`) plus the loop's
    `#pendingHumanMessage` check; an Agent sleeping in `wait` should be marked
    idle the way the pause gate does it (`#setAgentIdle` true while waiting,
    false when woken). A timer or event wake calls the same `wake` and then
    takes whatever fired from the durable store; the Container restarts lazily
    on the next tool call.
  - **For 16 (CLI):** `POST /api/sessions/{id}/agents/{slot}/messages` with
    `{text}` → 201 `HumanMessage` (`deliveredAt: null`); `GET` the same path for
    the messages and their `deliveredAt`. Codes to print: `404 not_found`,
    `409 invalid_state` (a terminal Session), `400 invalid_request` (empty or
    blank text, unknown field). `POST /api/sessions/{id}/resume` is what makes a
    paused Session deliver a pending message.
  - **For 11's Dashboard work / 13-15:** `AgentSummary.container` (`running` |
    `stopped`) is part of the `Session` record and of every `session` event;
    the Session page's task tree and the transcript page's agent tabs show
    `agent-container-<slot>` (`data-container`). A cost/disk/notification event
    can still be a new `FactoryEvent` kind, as ticket 11 noted.
  - **For 14 (disk and retention):** a stopped Container frees memory and
    processes, not files: the mounts (Overlay upper, scratch, Notes, `/skills`,
    the Agent's Cache path uppers) stay until the Agent finishes / the Session
    ends. `#humanTurnView` opens a throw-away Overlay (auto id `ov<N>`, label
    `operator message`) for a reviewer's human turn and discards it in the same
    turn's `finally` — nothing of it outlives the turn, and it is never in the
    stack.
  - **For 18/20/21 (Agent definitions, Subagents):** every Agent opened with
    `#openAgent` gets the same lifecycle (idle from open, busy while its own
    turn runs, stop after the grace). `activeSlot = null` and `legal = []` is
    how a human turn refuses every control tool; a generic engine should keep
    "no control tool is legal outside a phase". `#runHumanTurn` runs only at
    `awaiting_final_approval` (between phases) and in `#phase`'s turn boundary;
    if a generic workflow waits elsewhere (e.g. between Plan rounds) extend
    `#awaitFinalApproval`'s loop or call `#runHumanTurn` from the new wait.
  - **Notes mount constraint (for 16, 18, 20, 21, R1 and any later ticket that
    starts a reviewer Container after acceptance):** a reviewer `ContainerSpec`
    binds `<store>/notes/reviewer` at `/notes` for the whole run, but the Notes
    directory is deleted when the reviewer accepts (`sandbox.deleteNotes`). A
    Container restarted after that cannot start (`statfs …/notes/reviewer: no
    such file or directory`) and every tool call in the turn fails.
    `#humanTurnView` handles it by `sandbox.openNotes(REVIEWER_NOTES)` before
    the turn and `deleteNotes` in `release`; anything else that restarts a
    reviewer Container after acceptance must do the same, or remove the notes
    mount from the spec for throw-away turns. Assert it with a tool call in the
    turn (`write_file` + `bash`) — a text-only turn never starts a Container and
    hides the bug.
  - **Tests:** `test/idle-monitor.test.ts` (unit: one timer, grace read fresh,
    reconfigure, isIdle second look, failing stop, close; settings
    default/validation over the service and the HTTP API; an in-process
    `startDaemon`'s `factory.idle`), `test/container-lifecycle.test.ts` (e2e:
    the acceptance path with a 2 s grace; paused Session → stop → resume →
    files intact; abort while stopped; human message pending through a paused
    Session and a crash, delivered once, control tool refused; the in-process
    timer assertions; SIGTERM promptness via `DaemonHandle.exitInfo()`; a review
    round's Container not stopped; **a human message to the reviewer** at
    `awaiting_final_approval` with `write_file` + `bash` in its turn (throw-away
    view + fresh Notes, nothing left in the Sandbox or the export, Container
    running → stopped, completes on Final approval); **a human message sent
    mid-phase** while `worker_working` — delivered at the next turn boundary
    after the opening turn, once, before any nudge, with three nudges still
    allowed (MAX_NUDGES untouched), plus the `409 invalid_state` for an aborted
    Session), `test/dashboard-lifecycle.test.ts` (Playwright: container badge
    over the WS, the human message form, the Settings grace field). New
    helpers: `containerId`, `containerMountsOf`, `getBytes` (already there),
    `flattenedTree`/`reviewerNotesDir` (already there) in `test/helpers/podman.ts`
    and `test/helpers/sandbox.ts`, `DaemonHandle.exitInfo()` in
    `test/helpers/daemon.ts`.
  - **Gotchas:**
    - `AgentSummary.container` is **required** in the schema;
      `test/events-hub.test.ts`'s synthetic `Session` fixtures gained
      `container: "stopped"`, and the three `GET/PUT /api/settings` `deepEqual`s
      in `test/sandbox-sources-api.test.ts` gained `idleGraceSeconds: 600` (the
      Settings shape grew). Nothing was weakened.
    - `UpdateSettingsRequest` fields are now **optional** (absent = keep);
      `PUT {}` is valid and changes nothing. `SettingsService.update` calls
      `onChange` only when something was stored.
    - In an in-process daemon `daemon.token` is a `ResolvedToken`
      (`daemon.token.token`); `startDaemonProcess` returns the string.
    - `startDaemonProcess()` **owns** its temp home and `stop()` deletes it: to
      restart a daemon on the same data directory pass an explicit `home` and
      remove it yourself (as `daemonStarter` in the new e2e test does). The
      restarted daemon listens on a **new port** — build URLs from
      `daemon.url` each time, not once at the start (this cost one timeout).
    - A Session recovered paused at `awaiting_final_approval` delivers its
      pending human messages only after `resume` (the resume wakes the loop:
      `running.wake?.()`).
    - The faux script is read **at launch**: rewriting `PAT_A_MAT_FAUX_SCRIPT`
      between two Sessions of one daemon gives the second Session its own turns
      (the new e2e test uses this); `consumed` is per Agent transcript (per
      Session), not per daemon.
    - `#phase`'s nudge counter is unchanged: a human turn is not counted as a
      nudge, and the transcript's `purpose: "human"` entries are ignored by
      `inspectPhase` (which only matches `spec.purpose` and `nudge`), so
      transcript-driven recovery still lands in the same phase.
    - In an in-process daemon `daemon.close()` is idempotent (`if (closed)
      return`), so a test may close it inside the test body and again in
      `t.after`.

- **13 (read before 14, 15, 16, 22, 26–29, R1; the API is in `docs/v2/api.md` →
  "Usage and cost (ticket 13)"):**

  - **Where the code is.** `src/usage/cost.ts` (`MICROS_PER_USD`,
    `TokenCounts`, `NO_TOKENS`, `tokenTotal`, `tokenCountsOf`,
    `usageTokensOf`, `emptyUsageTotals`, `effectiveRates`,
    `estimateCostMicros`, `utcDayOf`, `addToUsageTotals`),
    `Factory.recordUsage`/`Factory.usageReport`/`Factory.#recordAssistantUsage`
    and `#sessionOf`/`#agentsOf` in `src/sessions/manager.ts`,
    `ProviderService.modelPrice(providerId, modelId)` in
    `src/providers/service.ts`, `src/models/faux.ts` (`FauxUsage`,
    `applyScriptedUsage`, the wrapped `streamSimple`), `src/schema.ts`
    (`UsageTokens`, `UsageTotals`, `UsageDayTotal`, `UsageProviderTotal`,
    `UsageSessionTotal`, `UsageAgentTotal`, `UsageReport`, and the new required
    `Session.usage` / `AgentSummary.usage`), store migration 9 (`usage_records`,
    `SCHEMA_VERSION` 9: `recordUsage`, `getUsageRecord`, `listUsageRecords`,
    `usageTotals`, `usageTotalsForSession`, `usageTotalsByAgentInSession`,
    `usageTotalsByDay`, `usageTotalsByProvider`, `usageTotalsBySession`,
    `usageTotalsByAgent`, `usageReport`), `GET /api/usage` in
    `src/daemon/server.ts`, web: `web/src/cost.ts` (formatting, no imports so it
    is unit-testable), `web/src/api.ts` (`UsageTotals`, `UsageReport`,
    `fetchUsage`), `web/src/views/UsageView.tsx`, the usage section of
    `SessionView.tsx`, the cost cells of `SessionsView.tsx`, the price fields of
    `ProvidersView.tsx`, `App.tsx` (`#/usage`, `nav-usage`), `styles.css`.
  - **The record.** One row per **finalized model response that reports
    tokens** — the hook is the Agent's `onMessage` in `#openAgent`
    (`#recordAssistantUsage`): every assistant message the conversation records
    is one model request, and its pi-ai `usage` gives the counts. A response
    with all four counts 0 records nothing; a request the pause gate refused
    became no message and records nothing; a retried request's failed attempt
    records nothing (no usage) and the retry that answers records one row. The
    table has **no foreign key to `sessions`**, so the history outlives the
    Session record (ticket 14): the Session id is a plain column that may name
    a deleted Session.
  - **Idempotence (tested).** `request_key = "transcript:<transcript entry
    id>"`, the primary key, inserted with `ON CONFLICT DO NOTHING`. A recovered
    Agent replays its transcript from `history` and never records those
    messages again, and a repeated key would change nothing anyway. Two tests
    in `test/usage-recovery.test.ts` crash the daemon with SIGKILL:
    (1) during a tool call, after the assistant message (and its row) is on
    disk — 3 requests stay 3 rows, cost 385 micro-USD; (2) while a model request
    is in flight (`delayMs`) — the recovered Session makes that request again
    and only the attempt that answered is counted (2 rows). A crash between the
    transcript append and the usage insert can lose at most that one row.
  - **For 26–29 (compaction and auxiliary model calls):** call
    `Factory.recordUsage({ requestKey: "aux:<id>", sessionId, agentId, slot,
    providerId, modelId, tokens })` — it takes the model's price **now**, keeps
    the rates applied and publishes the Session. It returns `null` for an all-zero
    usage and `{ recorded: false }` for a key already recorded, so a compaction
    replayed after a restart must use a **stable** key (the transcript entry or
    its own durable record id), not a random one, or it will count twice. The
    hook for a transcript-borne request is `#recordAssistantUsage`; a
    companion conversation (a compaction model) that goes through
    `AgentRuntime.open` would need its `onMessage` to call it too — the one in
    `#openAgent` is tied to an Agent's own transcript.
  - **For 22 (token budget):** a Session's token totals are
    `Session.usage.tokens` (`input`, `output`, `cacheRead`, `cacheWrite`,
    `total`) and per Agent `AgentSummary.usage.tokens`;
    `store.usageTotalsForSession(sessionId)` is the same number without going
    through the API, and `store.usageTotalsByAgentInSession(sessionId)` gives
    one Agent's. `Factory.recordUsage` returns the row it wrote, so a budget
    check can read the running total right after a request. Count **tokens**
    from `usage.tokens.total` (it includes the cache categories), and note that
    a request's row is written when its response is final — a Session that is
    paused between turns has already counted everything it spent.
  - **For 14 (disk and retention):** `usage_records` is **usage** (tokens and
    cost), not disk. Deleting a Session row today fails if any *other* table
    references it (`agents`, `human_messages` have `ON DELETE CASCADE`), and
    `usage_records` has no reference at all, so a tombstone plus the usage
    history is what `GET /api/usage` serves afterwards: `bySession` and
    `byAgent` keep the deleted Session's id, `GET /api/sessions` no longer
    lists it. `Factory.listSessions` sums only the listed Sessions, so the
    overview's total is "the Sessions shown" while `/api/usage` is everything —
    ticket 14 may want the overview to read `/api/usage` once a Session can be
    deleted. A **purge** must delete the Session's `usage_records` too
    (`DELETE FROM usage_records WHERE session_id = ?`) or the history stays
    (that is a decision for 14; the table has an index on `session_id`).
  - **For 15 (notifications):** a `session` event already carries the cost, and
    the Factory publishes one after every usage record, so a notification that
    wants "cost so far" needs no new event. A new `FactoryEvent` kind is still
    the right shape for a notification of its own.
  - **For 16 (CLI):** `GET /api/usage` returns the whole report (no query
    parameters, `404` on a sub-path); print `costMicros / 1_000_000` as USD and
    say "unpriced" when `unpricedRequests > 0`. `Session.usage` and
    `AgentSummary.usage` come with every Session. A model's price is set with
    `PUT /api/providers/{id}/models/{model}` `{ "cost": { input, output,
    cacheRead, cacheWrite } }` (`null` clears the pin) — for the faux Provider
    that PUT is also what creates the model row, which is how a demo prices
    `faux/m1`.
  - **For R1 / later Dashboard work:** the overview total is the sum of the
    listed Sessions' `usage` (no extra request); the Usage page refetches
    `/api/usage` on `session` events (coalesced, 150 ms) and after a reconnect,
    with no polling. `listSessions` runs three small indexed queries per
    Session (agents, usage totals, per-Agent usage); if a Factory ever holds
    thousands of Sessions that is where to cache, and `usage_records` has
    indexes on `session_id`, `agent_id`, `provider_id` and `day`. The
    `usageReport()` SQL is a `GROUP BY` over the whole table (fine for hundreds
    of thousands of rows; a day index exists if a date filter is ever needed).
  - **Tests:** `test/usage-cost.test.ts` (unit: the formula per token category,
    exact decimal arithmetic and half-away-from-zero rounding, scientific
    notation prices, the cache-price fallback, a free model, `tokenCountsOf`,
    the UTC day, `addToUsageTotals`, the store's rollups over **two Provider
    ids with different prices plus an unpriced one** and a request either side
    of midnight UTC, duplicate keys, a usage row surviving its Session's
    deletion with `foreign_keys = ON`, the faux `usage` validation, and the
    Dashboard's cost labels), `test/usage-e2e.test.ts` (e2e, real daemon and a
    real one-shot Session on the faux Provider, `write_file` in a real
    Container: exact per-Agent/per-Session/per-Provider/per-day totals and
    costs, one row per request with its rates applied, the price-edit test
    (unpriced → priced → doubled, old rows and totals unchanged), the retry
    test (the 429 attempt leaves no row, the retry does; the trace shows three
    attempts), and the `/api/usage` auth/405/404 cases),
    `test/usage-recovery.test.ts` (the two crash cases above),
    `test/dashboard-usage.test.ts` (Playwright: unpriced overview row and
    Session page and Usage page, then a priced Session updates the open Usage
    page over the WebSocket, the Session page's per-Agent costs, the price
    editor on the Providers page, and the recorded totals unchanged after it).
  - **Coverage boundary (be honest):** **the per-Provider rollup with two
    different Provider ids is covered at unit level only** (`usage-cost.test.ts`
    records rows for `anthropic`, `local-llama` and `unpriced-endpoint` through
    the store). Over HTTP there is exactly **one** Provider that streams in
    this suite — the faux Provider — so the e2e and browser tests can only show
    `byProvider` with a single `faux` entry. The per-day rollup *is* exercised
    end to end, with one day (today, UTC); the day **boundary** is unit-tested.
  - **Fixture changes (nothing weakened):**
    - `test/events-hub.test.ts`: the synthetic `Session` gained `usage` and both
      synthetic Agents gained `usage` (a `NO_USAGE` constant), because
      `Session.usage` and `AgentSummary.usage` are required fields.
    - `test/dashboard-lazy.test.ts`: the two placeholder assertions
      (`session-cost` is `—`, the row says "not tracked yet") became
      `session-cost` is `—`, `session-cost-note` is `unpriced` and
      `session-tokens` matches `^[\d,]+ tokens$` — the placeholder is gone, and
      the assertion now pins the unpriced state (the faux model has no price in
      that test) instead of the old placeholder text.
  - **Timings (measured on this host, `--test-concurrency=2`, load averages
    from `uptime`):** the suite without ticket 13's 18 tests — the four new test
    files moved aside, ticket 13's daemon code still in place — **241 tests,
    291 s** (`duration_ms`; real 4m54, `user` 1m21, `sys` 24 s) at load
    1.2–3.0. With them: **259 tests, 467 s** (real 7m49, `user` 1m29, `sys`
    26 s) at load 2.9–3.5, 334 s on an earlier run at load 1.2, and 312 s
    (real 5m14, `user` 1m28, `sys` 25 s) on the final run that started at load
    1.3 (and climbed to 4.8). The 18 new tests alone (their four files,
    concurrency 2) are 56 s wall, 14 s of which
    is the global setup every run pays anyway; 6 of them are unit-fast and the
    slowest single test is ~7 s under load. So the added CPU is about **8 s**
    of `user` time (+10 %); the wall time is dominated by host load (7 users
    were active and the load average moved from 1.2 to 3.5 during the runs).
  - **Gotchas:**
    - `turns[request - 1]` in `resolveFauxModel` is the turn a request consumes:
      `requests` is initialised to `consumed` for a resumed Agent, so the index
      is **not** `consumed + request - 1` (that bug made a recovered Agent's
      second turn report pi-ai's estimated usage instead of the scripted one;
      the recovery test caught it).
    - `Type.Intersect([Type.Object({ day }), UsageTotals])` does **not** work in
      TypeBox 1.x when the members set `additionalProperties: false`: each
      member then refuses the other's field and `Value.Check` returns false.
      The rollup types therefore repeat the shared fields
      (`USAGE_TOTAL_FIELDS`), never `Intersect`.
    - `Session.usage`/`AgentSummary.usage` are **required** (all zeros for a
      Session that made no request), not optional.
    - The e2e tests read the daemon's `factory.db` from the test process
      (`new FactoryStore(resolvePaths(daemon.home).database)`) to check the rows
      themselves; that is fine with WAL while the daemon runs, and it closes
      the store again.
    - A Session whose scripted turns only call control tools never starts a
      Container, so its requests are recorded in ~0.7 s; the `write_file` turn
      is what makes the first e2e test real (it starts a Container).
    - The trailing `await waitFor("the report to stay empty", …)` in
      `usage-e2e`'s API-shape test is pointless and was dropped; the empty
      report is asserted directly.
    - `web/src/cost.ts` deliberately imports nothing (the shapes are declared
      structurally), so `test/usage-cost.test.ts` can import it: importing
      `web/src/format.ts` from a root test would pull `api.ts` (which uses
      `window.localStorage`) into a tsconfig without the DOM lib.
  - **No ADR changed:** usage and cost are the SPEC's story 103 and its
    "Storage" decision ("SQLite holds state: sessions, agents, configuration
    records, usage, tombstones"); nothing in `docs/adr/` is contradicted.

- **14 (for 15, 16, 11, 19/20/21/22, 30, R1):** read `docs/v2/api.md` →
  "Disk and retention (ticket 14)" for the full contract and
  `docs/v2/sandbox-store.md` → "Ticket 14's two changes to the store".
  - **Where the code is.** `src/storage/disk.ts` (`FreeSpaceProbe`,
    `statfsProbe`, `DiskGuard`, `DEFAULT_DISK_GUARD_INTERVAL_MS = 30_000`),
    `src/storage/service.ts` (`StorageService`, `SESSION_STORAGE_CATEGORIES`,
    `FACTORY_STORAGE_CATEGORIES`, `sessionCategoryOf`, `factoryCategoryOf`),
    `src/settings.ts` (`DISK_GUARD_SETTING = "disk.guardFreeBytes"`,
    `SettingsService.diskGuardFreeBytes()`), `src/sessions/manager.ts`
    (`startDiskGuard`, `diskGuard`, `storageReport`, `sessionHazards`,
    `archiveSession`, `deleteSession`, `purgeSession`, `tombstones`, `notices`,
    `markNoticeRead`, `sessionTitleOf`, `#pauseAllForDiskGuard`, `#notify`,
    `#dropSandbox`, `#requireNotArchived`, `#requireRetirable`,
    `#sessionRemoved`), `src/daemon/server.ts` (the routes, plus
    `DaemonOptions.freeSpace` / `diskGuardIntervalMs`),
    `src/daemon/store.ts` (migration 10 and 11, `setSessionArchived`,
    `deleteSession`, `putTombstone`/`getTombstone`/`listTombstones`/
    `deleteTombstone`, `createNotice`/`getNotice`/`listNotices`/
    `markNoticeRead`, `deleteUsageForSession`/`countUsageForSession`),
    `src/sandbox/store.ts` (`GIT_SCAN_CONFIG`, `gitArgs`, hardened `runGit` and
    `findRepos`, `archive()` removes `exports/`, `openSandbox({ garbageCollect:
    false })`), `src/daemon/events.ts` (`FactoryEventSink.sessionRemoved`/
    `notice`, `#matches`), web `api.ts`/`App.tsx`/`format.ts` (`formatBytes`)/
    `views/SessionsView.tsx`/`SessionView.tsx`/`SessionRetention.tsx`/
    `UsageView.tsx`/`SettingsView.tsx`, four new test files and two new test
    helpers.
  - **Schema and shapes.** `SCHEMA_VERSION` is **11**: migration 10 adds
    `sessions.archived`, `sessions.archived_at`, `sessions.finished_at` and the
    `tombstones` table; migration 11 adds `owner_notices`. `Session` gained
    three **required** fields (`archived`, `archivedAt`, `finishedAt`) and
    `Settings`/`UpdateSettingsRequest` gained `diskGuardFreeBytes` (required /
    optional) — fixtures that build a `Session` or deepEqual `Settings` were
    updated honestly: `test/events-hub.test.ts`'s `sessionOf`,
    `test/idle-monitor.test.ts`'s three `settings.get()/update()` deepEquals,
    `test/sandbox-sources-api.test.ts`'s four `/api/settings` deepEquals, and
    `test/usage-cost.test.ts`'s `SCHEMA_VERSION === 11`. New schemas:
    `StorageBreakdown`, `LayerStorage`, `SessionStorage`, `StorageReport`,
    `GitRepoHazards`, `GitHazardReport`, `Tombstone`,
    `TombstoneListResponse`, `PurgeResponse`, `OwnerNotice` (with
    `$id: OwnerNoticeKind` on its `kind` union), `NoticeEvent`,
    `SessionRemovedEvent`; `FactoryEvent` is the union of five kinds now.
    `finished_at` is set once, by `setSessionStatus` when a Session first
    reaches a terminal status, and by `createSession` for a Session seeded
    straight into a terminal status.
  - **Owner notices are ticket 15's starting point.** `owner_notices` (id,
    kind, title, message, session_id, created_at, read_at) is durable and
    nothing ever deletes a notice (a purge leaves them). `Factory.#notify()`
    is the one way to raise one: it stores, logs and publishes the `notice`
    event. The `notice` event is matched for **every subscription of every
    view** (`EventConnection.#matches` returns true when the connection has at
    least one subscription), which is how the App shell's banner works on any
    page with no extra view kind — a needs-you inbox in T15 can do the same
    and should add its kinds to `OwnerNotice.kind` (extend the union
    additively) and `GET /api/notices` stays the list. `readAt` is the
    dismissal; `POST /api/notices/{id}/read` is idempotent and keeps the first
    time. The disk guard's notice has `kind: "disk_guard"`, `sessionId: null`
    and text that names free space, the threshold, that every unfinished
    Session was paused, that new launches are refused and that nothing resumes
    on its own. **The disk guard notifies the owner only** (SPEC, Notifications
    section): no recipients, no browser notification and no SMTP until T15, and
    T15 must not route a `disk_guard` notice to Session recipients.
  - **The disk guard.** `Factory.startDiskGuard(intervalMs)` (called by
    `startDaemon` right after `recover()`) takes one check and arms the one
    timer; `factory.diskGuard` exposes `armed`, `active`, `activatedAt`,
    `checks`, `freeBytes`, `totalBytes`, `thresholdBytes`, `intervalMs`,
    `check()`, `arm(ms)`, `close()`. `arm()` is idempotent and reschedules the
    one timer at a new interval (never a second loop); `Factory.close()` calls
    `close()`, and `test/disk-guard.test.ts` asserts a child daemon exits
    cleanly on SIGTERM with the loop armed. **The free-space probe seam is
    `FactoryOptions.freeSpace` / `DaemonOptions.freeSpace` only** — an explicit
    constructor option (`{ freeBytes(), totalBytes() }`); there is no
    environment variable, no setting and no API field that swaps it, so
    production always measures the real filesystem with `statfsProbe(home)`
    (`fs.statfsSync`, `bavail × frsize`, falling back to the nearest existing
    parent). `diskGuardIntervalMs` (Factory and daemon option) shortens the
    loop for a test. A settings change makes the guard take one check at once
    when it is armed, so raising the threshold above the current free space acts
    inside the request. **Semantics:** it acts on the crossing — every Session
    row that is not `completed`/`failed`/`aborted` gets `paused: true` and its
    live gate paused (an already-paused one keeps its pause, an
    `awaiting_final_approval` one is paused too); one owner notice per
    crossing; `POST /api/sessions` answers `409 disk_guard_active` and creates
    nothing (the check runs at the top of `Factory.launch`, before any
    validation); recovery to the threshold clears `active` and **resumes
    nothing**, and clearing raises no notice. While active the guard does not
    re-pause a Session the Operator resumed. **For T22:** `Session.paused` is
    still one boolean with no reason field, and 22's token-budget guard must
    keep its own state and its own "do not re-pause" rule; if a pause reason is
    wanted, add a column and have both guards write it.
  - **Retention.** `archiveSession`/`deleteSession`/`purgeSession` take a
    **terminal** Session only (`#requireRetirable`: 409 `invalid_state` naming
    the status otherwise, and a live run counts as not over), are idempotent
    (archive → 200 with the same `archivedAt`; delete → 200 with the same
    Tombstone, `deletedAt` included; purge → `404 not_found` the second time),
    and never look at the hazard scan. `archive` removes the store's Layers,
    Overlays, views, Notes, `exports/` and `tmp/` (leaving `store.json` with its
    `archived` record), plus `sessions/<id>/caches`, `sessions/<id>/skills` and
    each `agents/<slot>/scratch`; **Plans live at `sessions/<id>/plans/`** and
    are kept by an archive and removed by a delete — T19/20 should write Plans
    there so the storage categories and retention pick them up for free. An
    archived Session's record is read-only: `pause`, `resume`, `abort`,
    `final-approval`, a human message and `GET .../export` all answer `409
    invalid_state` with "is archived" in the message (`#requireNotArchived`).
    `delete` removes the whole `sessions/<id>/` directory and the Session row
    (Agents and human messages cascade) and writes the **Tombstone**; the
    usage records stay. `purge` removes the directory, the row, any Tombstone
    and `DELETE FROM usage_records WHERE session_id = ?`, and is also how a
    deleted Session's Tombstone and usage rows are dropped. A deleted Session
    is `404 not_found` on `GET /api/sessions/{id}`, its transcript and its
    hazards. **For T30/31:** `Tombstone.project` is `null` and `prLinks` is
    `[]`; `putTombstone` takes both (`NewTombstone`), and `Tombstone.title` is
    `sessionTitleOf(prompt)` — the first non-blank line, whitespace squashed,
    120 characters, `(no prompt)` when the prompt is blank. There is still no
    title field on a Session.
  - **Storage report.** `GET /api/storage` measures the file system fresh on
    every request: `StorageService.sessionStorage()` walks
    `sessions/<sessionId>/` once and classifies every entry into one of twelve
    categories (so the categories add up exactly to the Session's totals),
    **skipping mounted view directories** (`mountPointsUnder`, or an Overlay's
    fuse view would count its Layers twice); the per-Layer rows are the Sandbox
    store's own `usage()` numbers, read through `openSandbox({ garbageCollect:
    false })` so a report never removes anything. A Session with no directory
    is all zeros; a leftover `sessions/<id>` directory no Session claims is
    listed; archived Sessions are listed with `layers: []`. `filesystem` is the
    data directory's filesystem; **Environment images are not measured** (they
    live in Podman's storage) and nothing removes them.
  - **Hazard scan.** `GET /api/sessions/{id}/hazards` answers the store's
    `scanGitHazards()`: a throw-away read-only fuse view mounted over the
    **current Layer stack**, host `git` run with its working directory at each
    repository's directory inside that view, everything discarded with the view.
    A running Session's worker Overlay is not in the stack, so unsubmitted
    hazard-bearing work is invisible until a Checkpoint is integrated; an
    archived Session (no Layers) and a Session with no store answer `{ repos: [],
    hasHazards: false }`; an unknown id is 404; a missing `git` is `503
    git_unavailable`. A repository with **no commits** reports its untracked
    files, no unpushed commits, no local-only branch (an unborn branch is not a
    ref) and an empty stash list.
  - **Host hardening of the scan — the rule (do not weaken it in later
    tickets): no program a Sandbox repository names can run on the host, and no
    repository of the Sandbox can make the scan read or write a directory
    outside the Sandbox.** Every scan `git` call goes through `gitArgs(cwd,
    args)` with `GIT_SCAN_CONFIG`, per-repository filter overrides and a minimal
    environment:
    - `--no-optional-locks --no-pager` and `GIT_OPTIONAL_LOCKS=0`: git writes
      nothing (no index refresh), `stdio` ignored/piped, 60 s timeout per
      command;
    - **`--work-tree=<path.resolve(cwd)>`** — the work tree the scan reads is the
      repository's directory inside the view, whatever the repository's
      `core.worktree` says. Found in review: a repo whose `.git/config` set
      `core.worktree` at a host directory made `git status` list host file names
      into `GitHazardReport` and the Dashboard; `--work-tree` pins it (tested
      with a canary file in a host directory: never named, host directory
      fingerprinted unchanged, the repo's own untracked file reported);
    - **`-c filter.<name>.clean=cat -c filter.<name>.smudge=cat
      -c filter.<name>.process=` for every filter driver the repository's config
      names** — the names are read first with a command that runs nothing
      (`git config --local --includes --name-only -z --get-regexp
      '^filter\..*\.(clean|smudge|process)$'`, `filterOverrides()`), which
      includes whatever `include.path` files name. Found in review: a repo with
      a committed `.gitattributes` (`* filter=evil`) plus `filter.evil.clean`
      (or `.process`) ran the script on the host during `git status`; the
      identity override stops it (`cat` is the identity filter, the empty
      `process` value disables a long-running filter process). This also protects
      a repo the Agent legitimately sets up with `git-lfs`;
    - `-c core.hooksPath=/dev/null`, `-c core.fsmonitor=false`,
      `-c core.attributesFile=/dev/null`, `-c core.pager=cat` (with `--no-pager`
      and `GIT_PAGER=cat`), `-c core.sshCommand=false`, `-c core.editor=false`,
      `-c credential.helper=`, `-c protocol.allow=never`,
      `-c log.showSignature=false`, `-c gpg.program=false`,
      `-c status.showUntrackedFiles=normal`, `-c status.submoduleSummary=false`,
      `-c safe.directory=*`;
    - environment: `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
      `GIT_CONFIG_SYSTEM=/dev/null`, `GIT_ATTR_NOSYSTEM=1`,
      `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_ASKPASS=false`,
      `SSH_ASKPASS=false`, `GIT_SSH_COMMAND=false`, `GIT_PAGER=cat`, `LC_ALL=C`,
      and only `PATH` and `HOME` from the host;
    - `findRepos` refuses a `.git` **file** whose `gitdir:` resolves outside the
      view (a linked checkout or submodule pointing at a host path) and the
      daemon logs the skip.

    `-c` beats the repository's `.git/config`, and the environment drops the
    system and global configs. Tests in `test/retention.test.ts`: the hostile
    repository (hooks, fsmonitor, gpg, filter drivers) where an unhardened `git
    status` in a copy drops the marker and the scan does not; a hardened `git
    status` *without* the filter overrides on a copy, which does run the filter
    driver; the `core.worktree` canary; the Layer tree fingerprinted unchanged
    and every manifest re-verified after each scan. **What is not covered:** the
    rule is about programs and paths; a repository owning its own `.gitignore`
    can still hide its files from `git status` (that is normal git behaviour and
    the store's documented exclude rule), and git reads the repository's own
    objects and refs. `src/sandbox/sources.ts`'s **clone** env (ticket 07) is the
    other host-side git invocation — ticket 30 must give it the same treatment
    (no host config, no hooks, no prompts, no filters, a pinned work tree).
  - **New REST surface.** `GET /api/storage`, `GET /api/sessions/{id}/hazards`,
    `POST /api/sessions/{id}/archive|delete|purge` (empty
    `SessionControlRequest` body), `GET /api/tombstones`, `GET /api/notices`
    (`?unread=true`), `POST /api/notices/{id}/read`. Errors to print in the
    CLI (T16): `409 disk_guard_active` (a launch while the guard is active),
    `409 invalid_state` (archive/delete/purge of a running Session; pause,
    resume, abort, final-approval, a human message or an export of an archived
    one), `503 git_unavailable`, `404 not_found` (unknown Session, a purged
    Session purged again, an unknown notice). `tombstones` and `notices` are
    `GET`-only (`405` on `POST`); the retention routes are `POST`-only.
  - **Dashboard (for 15, 16, 31, R1).** The overview shows
    `storage-summary` (`storage-free`, `storage-total`, `storage-factory`,
    `storage-threshold`), a `disk-guard-banner` while the guard is active, a
    real `session-disk` cell (text plus `data-bytes`, replacing ticket 11's
    placeholder — `test/dashboard-lazy.test.ts` now asserts the printed size
    agrees with the byte count), a `session-archived` badge, a
    `session-layers-count` ("2 Layers" / "no Layers") and a `tombstones` panel
    of `tombstone` rows (`tombstone-title`, `tombstone-outcome`,
    `tombstone-cost`, `tombstone-tokens`, `tombstone-deleted`). The Session page
    shows `session-storage` (`session-storage-total`, `session-storage-categories`,
    `session-layers` with `layer-usage` rows carrying `data-layer-id`/`data-kind`
    and `layer-kind`/`layer-bytes` (+`data-bytes`)/`layer-entries`/`layer-in-stack`,
    `session-storage-no-layers`), `session-archived-note` (and hides
    `SessionControls` when archived) and a `session-retention` section:
    `archive-session`, `delete-session`, `purge-session` (all disabled unless the
    Session is over, `archive-session` hidden when archived) which open a
    `retention-confirm` panel (`data-action`) holding `hazard-warning`
    (`hazard-scan-pending` → `hazard-scan-summary`, `hazard-repo` rows with
    `data-repo-path` and `hazard-uncommitted`/`hazard-unpushed`/
    `hazard-branches`/`hazard-stashes`), then `confirm-archive`,
    `confirm-delete`, `confirm-purge` and `cancel-retention`. The App shell
    carries `notice-banner` (`notice`, `data-kind`, `data-notice-id`,
    `notice-title`, `notice-message`, `notice-dismiss`) and `removed-banner`
    (`removed-message`, `removed-dismiss`); it fetches `GET /api/notices` on
    unlock, adds notices from `notice` events on the page's one client
    (`EventClient.onEvent` sees every event of the page's subscriptions) and
    refetches them on a resync. `navigate()` clears the `removed-banner`
    message, so a page that has one to set does it **after** calling its
    `onBack()`/`navigate()`. The Usage page adds `data-tombstoned` to
    `usage-session` rows plus a `usage-session-tombstone` badge and refetches
    usage and tombstones (coalesced 150 ms) on `session` **and**
    `session.removed`. The Settings page has `disk-guard-gb` (GB = 1024³
    bytes). `TranscriptView` now ignores `notice` and `session.removed` events.
    Overview/Session pages refetch `/api/storage` coalesced at 200 ms on session
    events and `session.removed`; no polling was added anywhere.
  - **Tests and timings.** New: `test/retention.test.ts` (11 tests, in-process
    `Factory`, no Podman, ~2 s), `test/disk-guard.test.ts` (6 tests, unit +
    in-process Factory + a child daemon's SIGTERM, ~2.2 s),
    `test/retention-api.test.ts` (2 tests, a child daemon on a seeded home,
    ~1 s), `test/disk-guard-e2e.test.ts` (1 test, **real Podman + faux + fake
    probe + `ws` client + Playwright**, three real Sessions, ~9.5 s of test
    time, ~22 s with the global setup), `test/dashboard-retention.test.ts` (1 Playwright test on a
    seeded daemon, ~1.4 s, ~14 s with the setup). Helpers:
    `test/helpers/retention.ts` (`seedRetentionSession` — a finished Session
    with a real Sandbox store from a `host-path` source, an optional integrated
    Checkpoint, transcripts, caches, a `/skills` view, scratch, a Plan and
    priced usage records; `listTree`; `retentionMechanismsOk`, which skips a
    test when `fuse-overlayfs` or `git` is missing) and
    `test/helpers/gitfixtures.ts` (`gitIn`, `makeCleanRepo`, `makeHazardRepo`,
    `makeRepoWithNoCommits`, `makeHostileRepo`, `fingerprintTree`). One test
    was added to `test/events-hub.test.ts` (the two new event kinds' scoping),
    so the suite is **281 tests** (259 before this ticket + 22: the extra two
    are the filter-driver and `core.worktree` hardening tests added after
    review). Full `--test-concurrency=2` runs: 278 tests in **389.7 s** and
    **416.5 s**; then (after a third run caught a bug in *this ticket's own* new
    overview assertion — `assertSizeText` compared the printed size with the
    byte count to ±1 byte, which the printed unit's one-decimal rounding can
    exceed; it now allows half a tenth of the unit and reads the text and
    `data-bytes` in one DOM read) 279 tests in **371.4 s** and again in the
    next run; then after the two hardening refusals 281 tests in **341.3 s**,
    **460.0 s** and **322.8 s** (three green runs; the host was clearly busier
    on the second). The host was shared, so wall time tracks load; the
    added tests are ~14 s of test time. v1 stays 229.
  - **Gotchas.** (1) `Factory.recover()` (which `startDaemon` always runs)
    removes the shared **caches**, the `/skills` views and the non-integrated
    Checkpoints of every Session it does not resume, so a **seeded daemon**
    loses those at startup: assert "archive removes caches and the `/skills`
    view" through an in-process `Factory` that never recovers
    (`test/retention.test.ts`), and use the seeded daemon for the HTTP shapes
    (`test/retention-api.test.ts`). (2) `makeHostileRepo` configures
    `core.hooksPath` **after** the commit that adds the hooks — git runs them
    otherwise. (3) `seedRetentionSession` takes `fixture` (a host directory
    copied into the bottom Layer) and `checkpoint: true`; both the Checkpoint
    and the hazard scan need `fuse-overlayfs`, and the scan needs host `git`
    (`retentionMechanismsOk`). (4) An in-process `startDaemon({ freeSpace })`
    drives real Podman Sessions, and Playwright can point at it — but the
    Dashboard's static files come from `dist/web`, so `npm run build:web` (the
    `pretest`) must have run. (5) A faux script is consumed per Agent from turn
    1: a Session that already used two worker turns needs a **third** scripted
    turn before another human message can run, or that turn fails the Session
    (`No more faux responses queued`). (6) `#requireRetirable` treats a Session
    with a live run as not over even if its row says terminal. (7) The disk
    guard's `check()` is synchronous and re-entrancy guarded; `onBelow` must not
    await.
  - **No ADR changed:** ticket 14 implements SPEC stories 71–77, the "Disk and
    retention" and "Storage" decisions (SQLite holds tombstones and notices; the
    store's `archive()`/`scanGitHazards()` seam was already in ADR-0003) and
    ADR-0005's event model (two new event kinds on the same hub, no new
    channel). Nothing in `docs/adr/` is contradicted.

- **15 (read before 16, 17, 11, 19/20/21/22, 30, 31, R1; the API is in
  `docs/v2/api.md` → "Notifications (ticket 15)"):**
  - **Where the code is.** `src/notifications/content.ts` (email addresses and
    the "plain address" rule `EMAIL_PATTERN`, `oneLine`/`clipText`
    sanitisation, `resultFromHandoff`/`acceptedResultFromTranscript`,
    `notificationTitle`/`notificationMessage`/`emailSubject`/`emailText`, the
    inbox item builders, `sessionTitleOf`), `src/notifications/recipients.ts`
    (`normalizeEmailRecipients`, `recipientsProblem`),
    `src/notifications/mail.ts` (`MailTransport`, `OutgoingMail`,
    `JsonlMailTransport` (test-only), `RecordingMailTransport` (in-process
    fake), `SmtpMailTransport`, `resolveMailTransport`, `smtpConfigProblem`,
    `MAIL_TRANSPORT_ENV`), `src/notifications/service.ts`
    (`NotificationService`: `raise`, `flush`, `list`, `notices`, `inbox`,
    `dismiss`, `markNoticeRead`, `isBlockingReason`),
    `src/daemon/running-marker.ts` (`readRunningMarker`,
    `writeRunningMarker`, `removeRunningMarker`; `<home>/daemon.running`),
    `src/daemon/paths.ts` (`DaemonPaths.running`), `src/settings.ts` (setting
    `notifications.smtp`, `SMTP_SETTING`, `DEFAULT_SMTP_SETTINGS`,
    `SettingsService.smtp()`, `.smtpPassword()`, `.operatorEmail()`;
    `SettingsServiceOptions.smtpPassword` reader), `src/daemon/store.ts`
    (migration 12, `createNotification`/`getNotification`/
    `getNotificationByDedupeKey`/`listNotifications`/`setNotificationDelivery`/
    `markNotificationRead`/`deleteNotificationsForSession`,
    `setSessionPaused(id, paused, reason)`), `src/sessions/manager.ts`
    (`Factory.notifications`, `#notify`, `#notifyForTransition`,
    `raiseCrashNotice`, `inbox`, `dismissInboxItem`, `notificationList`,
    `notices`/`markNoticeRead` now delegate), `src/daemon/server.ts` (`/api/inbox`,
    `/api/inbox/{id}/dismiss`, `/api/notifications`; the running marker in
    `startDaemon` and `daemon.close()`), `src/daemon/events.ts`
    (`FactoryEventSink.notification`, `#matches`), web
    `src/browser-notifications.ts`, `web/src/views/InboxView.tsx`,
    `web/src/App.tsx`, `SettingsView.tsx`, `SessionsView.tsx`,
    `SessionControls.tsx`, `TranscriptView.tsx`. New dependency:
    `nodemailer@^10.6.8` (imported lazily, only inside `SmtpMailTransport.send`).
  - **Schema and shapes.** `SCHEMA_VERSION` is **12**: migration 12 renames
    `owner_notices` to `notifications`, adds `dedupe_key` (unique partial
    index), `recipients` (JSON), `email_status`, `email_error`, `email_at`, and
    `sessions.pause_reason` + `sessions.recipients` (JSON). `Session` gained
    **two required fields** (`pauseReason`, `recipients`); `Settings` gained
    `smtp` (required, with the read-only `hasPassword`); `UpdateSettingsRequest`
    gained an optional `smtp`; `LaunchSessionRequest` gained
    `recipients?: string[]`. New schemas: `PauseReason` (+
    `BLOCKING_PAUSE_REASONS`), `SmtpSettings`, `UpdateSmtpSettings`,
    `SMTP_PASSWORD_SECRET`, `NotificationKind`, `OWNER_ONLY_NOTIFICATION_KINDS`,
    `EmailDeliveryStatus`, `NotificationDelivery`, `Notification`,
    `NotificationListResponse`, `InboxItemKind`, `InboxItem`, `InboxResponse`,
    `InboxDismissResponse`, `NotificationEvent`; `OwnerNotice.kind` is now
    `disk_guard | crash`. `FactoryEvent` has **six** kinds (`notification` is
    broadcast to every subscription, like `notice`). New errors:
    `400 invalid_recipient` (a launch recipients entry that is not a plain
    address), `400 invalid_request` (an SMTP field), `409 invalid_state`
    (dismissing a derived inbox item), `404 not_found` (an unknown inbox item or
    owner notice).
  - **Triggers.** `final_approval_needed` when a Session enters
    `awaiting_final_approval` (in `#run`, where the accepted result is in hand);
    `session_finished` on `completed` (`#run`, and `giveFinalApproval`'s
    no-live-run path, which looks the result up in the worker's transcript);
    `session_failed` on `failed` (`#fail`, and the `recover()` "could not be
    resumed" path); `session_blocked` for every Session the disk guard newly
    pauses (owner-only recipients); `disk_guard` per crossing (dedupe key
    `disk_guard:<activatedAt>`); `crash` at startup when the running marker was
    left behind (dedupe key `crash:<the marker's startedAt>`). **`aborted`
    notifies nobody** (the Operator did it).
  - **The blocked definition** (for 22 and 31): a Session is **blocked** when
    `paused && pauseReason !== null && pauseReason !== "operator"` and it is not
    terminal, and it is not in `awaiting_final_approval` (that Session gets its
    Final approval item instead — one item per Session). `pauseReason` is
    written by `Factory.pause()` (`operator`) and `#pauseAllForDiskGuard()`
    (`disk_guard`); `resume()` and a terminal status clear it. **A new blocking
    reason is one more `PauseReason` literal plus a
    `store.setSessionPaused(id, true, "token_budget")` call**: the inbox picks
    it up with no other change (22's token-budget pause should do exactly that
    and raise `session_blocked` with the Session's recipients, not
    `ownerOnly`).
  - **Inbox items are derived, never stored**: `approval:<sessionId>`,
    `blocked:<sessionId>`, `notice:<noticeId>`; `GET /api/inbox` answers
    `{ items, count }` sorted newest first by `createdAt` (`session.updatedAt`
    for a Session item, the notice's `createdAt` for a notice). Nothing is
    cached, so no stale item survives a restart, an approval, a resume, an
    archive, a delete or a purge. `POST /api/inbox/{id}/dismiss` takes the
    URL-encoded item id (`notice%3Antc_…`), marks the owner notice read, and
    refuses a derived item with `409 invalid_state`.
  - **Notification records and dedupe.** One row per transition, `dedupe_key`
    unique: `final_approval_needed:<sessionId>`, `session_finished:<sessionId>`,
    `session_failed:<sessionId>`, `session_blocked:<sessionId>:<reason>:<crossing>`,
    `disk_guard:<activatedAt>`, `crash:<previous startedAt>`. A duplicate key
    returns the existing row with `created: false` and sends **no** email — that
    is what makes a restart that replays a transition silent (tested: a crash
    while a Session waited for Final approval). **The email's body is never
    stored**; the record holds the title, the one-paragraph message, the
    recipients and the delivery outcome.
  - **Retention.** `deleteSession` and `purgeSession` call
    `store.deleteNotificationsForSession(id)` (`DELETE FROM notifications WHERE
    session_id = ?`) and report `notifications` in `PurgeResponse.removed`;
    `archive` keeps them. Owner notices (`session_id IS NULL`) are never removed
    by any retention action, and a purge of a Session with no rows left still
    answers `404` when there is nothing else either.
  - **The mail seam — do not break it in later tickets.** `resolveMailTransport`
    checks `PAT_A_MAT_MAIL_TRANSPORT` **first** (`jsonl:<path>` = the test-only
    fake, `none` = no transport, anything else = no transport plus a log line),
    and only then the SMTP settings. `smtpConfigProblem` needs `enabled`, a
    `host`, a `from` and the password; when it fails the delivery is recorded
    `skipped` with the reason and **no connection is attempted**.
    `FactoryOptions.mailTransport` / `DaemonOptions.mailTransport` is the
    in-process seam (a `RecordingMailTransport`); it wins over the settings and
    over the environment variable. `test/helpers/daemon.ts`'s `baseEnv()`
    deletes `PAT_A_MAT_MAIL_TRANSPORT` so a value in the test runner's own
    environment never reaches a child daemon. **No test contacts an SMTP
    server**: the e2e sets the SMTP host to `127.0.0.1:1` (a closed port) so an
    attempt would be recorded as `failed` instead of the expected `sent`, and
    asserts a `skipped` outcome where the configuration cannot send.
  - **Email content and its bounds** (for 31's PR links and 30's Projects):
    `emailSubject` = `[pat-a-mat] <kind label>: <title> (<sessionId>)` for a
    Session, `[pat-a-mat] <kind label>` for an owner-only notice; `oneLine`
    strips every control character (CR/LF included) and collapses whitespace,
    so a prompt whose first line holds `Bcc: attacker@evil.example` produces a
    one-line subject and the address never becomes a recipient (tested in
    `test/notifications-e2e.test.ts`). `emailText` holds the summary block, the
    message, the error/reason, then `Result` with `summary`, `report` (clipped
    to `MAX_RESULT_REPORT_LENGTH` = 4000 characters, cut marked with `…`), and
    `Artifacts` (at most 20 × 200 characters). **`emailText` clips the result
    itself**, so a caller handing over an unclipped report cannot blow the
    bound. Every subject, body, title and message passes
    `secrets.redactAll`, so a Secret value that reached a prompt or a result
    arrives as `[REDACTED:<NAME>]` (tested).
  - **The SMTP password is just a named Secret** (`SMTP_PASSWORD`), read with
    `settings.smtpPassword()` (installed by the Factory as
    `() => secrets.values([SMTP_PASSWORD_SECRET])[0]?.value ?? null`), never a
    grant, never in SQLite, never in a response (`smtp.hasPassword` is a
    boolean), never in the mail JSONL file, never in the daemon log — the e2e
    scans all of them plus every file of the Session's directory.
  - **Crash detection** is the running marker only: written **after** the port
    is listening (a start that fails leaves none), removed as the last thing
    `daemon.close()` does. A fresh data directory, a clean `SIGTERM` and the
    restart after it raise nothing; a `SIGKILL` leaves the marker and the next
    start raises one owner-only `crash` notice (all three cases tested against a
    real child daemon). **For 12/16/17:** anything that starts a daemon without
    going through `startDaemon` must not write or remove the marker; a second
    daemon on the same data directory while one is running would see the
    marker and raise a crash notice (there is no pid liveness check — a
    deliberate choice, since a reused pid would be a false negative).
  - **Dashboard (for 11, 16, 31, R1).** `#/inbox` (`InboxView`), nav
    `nav-inbox`, header `inbox-badge` (`data-count`) + `inbox-badge-count`,
    inbox test ids `inbox-count`, `inbox-empty`, `inbox-list`, `inbox-item`
    (`data-kind`, `data-item-id`), `inbox-item-title`, `inbox-item-kind`,
    `inbox-item-text`, `inbox-open-session`, `inbox-give-final-approval`,
    `inbox-dismiss`, `inbox-notice`, `inbox-error`; browser-notification
    control `enable-browser-notifications`, `disable-browser-notifications`,
    `browser-notifications-status` (`data-state` = `on`/`off`/`denied`/
    `unsupported`/`wanted`); settings test ids `smtp-operator-email`,
    `gmail-preset`, `smtp-host`, `smtp-port`, `smtp-secure`, `smtp-username`,
    `smtp-from`, `smtp-password` (`data-has-password`), `smtp-enabled`; launch
    form `launch-recipients` (a `<textarea>`, one address per line, placeholder
    = the Operator's address) + `launch-recipients-default`; Session page
    `session-recipients`, `session-recipient`, `session-recipients-none`, and
    `session-paused` now carries `data-reason` and says "paused by the disk
    guard" / "paused by the token budget" / "paused" (its text still matches
    `/paused/`). The App fetches `GET /api/inbox` on unlock and refetches
    (coalesced 250 ms) on `notification`, `notice`, `session` and
    `session.removed` events and on a resync — **no polling**. The browser
    notification is shown from the `notification` event when
    `localStorage["pat-a-mat.browserNotifications"] === "on"` and the stub/browser
    reports `Notification.permission === "granted"`; clicking it sets
    `window.location.hash` to `#/sessions/<id>` (or `#/inbox` for an owner-only
    notice). `web/src/browser-notifications.ts` is the seam
    (`BROWSER_NOTIFIED_KINDS`, `showBrowserNotification`).
  - **For 31 (PR ready for review):** the kind `pr_ready` is in
    `NotificationKind` (a Session notification, not in
    `OWNER_ONLY_NOTIFICATION_KINDS`) and `content.ts` already has its label
    ("Pull request ready for review") and a message; raise it with
    `this.#notify({ kind: "pr_ready", sessionId, dedupeKey:
    \`pr_ready:<sessionId>:<pr number>\`, result: resultOf(submission) })` and add
    its PR links to `emailText` (the body builder is the one place to change).
    `BROWSER_NOTIFIED_KINDS` in `web/src/browser-notifications.ts` does not
    include `pr_ready` yet.
  - **For 30 (Projects):** Project recipient defaults go in front of
    `normalizeEmailRecipients` in `Factory.launch` (a Project's list when the
    launch names none, before the Operator's address); `smtp.operatorEmail` is
    already the owner-notice recipient and the Session default.
  - **For 22 (token budget):** add `"token_budget"` use — it is already a
    `PauseReason` literal and in `BLOCKING_PAUSE_REASONS`; pause the Session with
    `store.setSessionPaused(id, true, "token_budget")` and raise
    `session_blocked` **without** `ownerOnly` so the Session's recipients are
    told. `blockReasonText` already words `token_budget`.
  - **For 16 (CLI):** `GET /api/inbox`, `POST /api/inbox/{id}/dismiss`,
    `GET /api/notifications[?sessionId=]`, `launch --recipient <email>`
    (repeatable), and the new codes `invalid_recipient`, `invalid_state`
    (dismissing a derived item). A CLI launch with no recipients gets the
    Operator's address, or none.
  - **Tests and timings.** New files: `test/notifications-value.test.ts` (11
    tests, pure unit + in-process Factory, ~0.6 s),
    `test/notifications-e2e.test.ts` (6 tests, child daemon + JSONL fake +
    faux, real Podman, ~11 s of test time: the approval/finish, skipped,
    no-password, clean-vs-unclean restart, recovery-into-awaiting-Final-approval
    and crash-mid-Session cases),
    `test/notifications-inbox-api.test.ts` (1 test, ~3.6 s),
    `test/dashboard-notifications.test.ts` (2 Playwright tests on an in-process
    daemon with a fake free-space probe, ~4 s), plus one test in
    `test/events-hub.test.ts` (a `notification` reaches every subscription).
    Additive fixture edits (nothing weakened): `test/events-hub.test.ts`'s
    `sessionOf` gained `pauseReason`/`recipients`, `test/idle-monitor.test.ts`'s
    two `Settings` deepEquals, `test/sandbox-sources-api.test.ts`'s four
    `/api/settings` deepEquals, `test/usage-cost.test.ts`'s `SCHEMA_VERSION ===
    12`. **One existing assertion was adapted, honestly:**
    `test/events-websocket.test.ts`'s raw-frame isolation check now exempts
    `notification` frames (a Factory-level broadcast, like `notice`) while still
    asserting that no other frame of a client subscribed to Session A carries
    Session B's id, and that a notification frame holds only the notification
    record and no transcript content.
    **Measured suite time, `--test-concurrency=2`, same host, same day:**
    before this ticket (commit `2d8287c`, in a `git worktree` with the same
    `node_modules`) **281 tests in 333 s**; after, on the submitted code,
    **302 tests** in **309 s, 299 s, 380 s** (301 tests, before the last two
    tests were added) and **379 s** (302 tests, the final run) — four green
    full runs. (An earlier full run of 327 s caught three failures: two browser
    test races and the WebSocket isolation test, all fixed and recorded under
    "Decisions for human review".) Host load dominates the wall time (T14 recorded 323–460 s for
    the same 281 tests); the 21 new tests add about 20 s of test time.
    `cd v1 && npm test` stays **229** (v1 untouched).
  - **Gotchas.** (1) A Playwright test that opens an in-process daemon must put
    the daemon's `close()` + `removeTestHome()` + `rmSync(dir)` in ONE `t.after`
    hook: a separate hook removing the temp dir runs before the views are
    unmounted and fails with `EBUSY`. (2) The launch form's recipients
    placeholder comes from `GET /api/settings` when the form mounts: a browser
    test must wait for the placeholder, not read it on first paint. (3) The
    inbox page refetches after its own dismiss/approve; a test that polls the
    API first may still see the old DOM — poll the DOM too. (4) `page.evaluate`
    with the stubbed `Notification` returns a plain array; the stub is installed
    with `page.addInitScript({ content })` and `permission = "granted"`, so the
    page's click on **Enable browser notifications** still runs
    `requestPermission()`. (5) A `notification` event is published for every
    notification, owner-only ones included, so a disk-guard crossing produces
    one `notice` event (the banner) and one or more `notification` events (the
    badge, the browser notifications): the App handles the banner from `notice`
    only. (6) `SettingsService.update({ smtp: {...} })` merges — an absent field
    keeps its value, so the Dashboard always sends the whole block. (7) The
    `NotificationService` queue is sequential and `Factory.close()` awaits it
    (bounded), so a daemon that is shut down right after raising a notification
    still sends its email.

- **16 (read before 17, 19, 20, 21, 22, 30, 31, 32, R1; the commands are in
  `README.md` → "The command line"):** the `pat-a-mat` command now has, beside
  `serve`, the seven client commands `launch`, `ls`, `pause`, `resume`, `abort`,
  `message`, `export` (and `help [command]`). `npm test` = **318 tests** (16 new:
  12 in `test/cli.test.ts`, 4 in the new `test/cli-e2e.test.ts`); `cd v1 && npm
  test` still 229. No existing test was weakened; the five ticket 02 CLI tests
  are unchanged and still pass.
  - **Where the code is:** `src/cli.ts` (dispatch, `EXIT_*`, `serve`),
    `src/cli/spec.ts` (the command table: one `CliCommandSpec` per command with
    its `synopsis`, `usage`, `arguments`, `options`, `notes` and a `daemon`
    flag; plus `CONNECTION_OPTIONS` and `SERVE_OPTIONS`), `src/cli/parse.ts`
    (`parseArgs`, `positionalArgs`, `commandHelp`, `topLevelHelp`),
    `src/cli/client.ts` (`resolveBaseUrl`, `resolveToken`, `resolveConnection`,
    `DaemonClient`), `src/cli/commands.ts` (`runClientCommand` and the seven
    commands, `formatCost`, `promptExcerpt`, `exportFileName`),
    `src/cli/errors.ts` (`UsageError`, `CliError`, `ApiRequestError`),
    `src/schema.ts` (`WORKFLOW_NAMES`, derived from the `WorkflowName` union).
    Tests: `test/cli.test.ts` (help, the command table, argument parsing, exit
    code 2, URL/token resolution, formatting — no daemon) and
    `test/cli-e2e.test.ts` (the CLI against a real daemon and rootless Podman);
    helper `test/helpers/cli.ts` (`runCli`, `cliEnv`, `CliRunner`).
  - **The table is the single source of truth.** The parser reads a command's
    options from `spec.ts`, `--help` is printed from it, and the tests iterate
    it: a new option cannot be parsed and undocumented, or documented and
    unparsed. `test/cli.test.ts` also pins the **documented command list**
    (`DOCUMENTED_COMMANDS`) — adding a command means adding its spec, its help
    assertions come for free, and the test fails until the list is updated.
  - **For 19, 20, 21, 32 (new Workflow names):** add the literal to the
    `WorkflowName` union in `src/schema.ts`. `WORKFLOW_NAMES` (exported right
    below it) is derived from that union, and the CLI's `--workflow` check
    reads it, so `--workflow <new name>` starts working with no CLI change.
    `pat-a-mat launch --workflow x` with an unknown name is a usage error
    (exit 2, before any request); the CLI never sends a name the schema does
    not have.
  - **For 17 (service install):** `pat-a-mat serve` is untouched — same flags,
    same startup lines, same SIGTERM/SIGINT path; `serve --help` is now printed
    from the command table (it still contains `serve options:` and the three
    flags, and the top-level `--help` still documents `--home`/`--port`/`--host`,
    `PAT_A_MAT_HOME` and the `Authorization: Bearer` curl line, which is what
    ticket 02's tests assert). A systemd unit or launchd agent keeps invoking
    `pat-a-mat serve`; the client commands read `PAT_A_MAT_URL`/`PAT_A_MAT_TOKEN`
    and are unaffected by the unit.
  - **For 22 (tree limits and token budget) and 30/31 (Projects, GitHub):** a
    new launch option is one `CliOption` entry in `launch.options` in
    `src/cli/spec.ts`, one line in `runLaunch` (which already builds a
    `LaunchSessionRequest` and omits what was not given) and one test. The
    `--json` output is the `Session` record, so a new `Session` field shows up
    there with no CLI change. `--recipient` is repeatable and already maps to
    `recipients`; 30's Project defaults will be the daemon's business, so the
    CLI needs no change unless it gains a `--project` flag.
  - **For R1:** the CLI is REST-only (no WebSocket, no transcript command, no
    polling command: `launch` prints the new Session and exits, `ls` is one GET).
    It has no `--token` option on purpose (a token in argv is in `ps`) — do not
    add one. `test/helpers/cli.ts`'s `CliRunner` fails a test that passes the
    token in argv and `assertTokenNeverLeaked()` checks argv, stdout and stderr
    of every run.
  - **Canonical session id resolution** (`resolveSessionId`): exact id, else a
    prefix that matches exactly one Session; several matches are a usage error
    (exit 2) naming the candidates; no match is sent to the API as given, so the
    daemon answers `404 not_found` and the CLI exits 1. Every client command
    resolves its `<session>` this way (one extra `GET /api/sessions`).
  - **Exit codes** (documented in `--help`, in each client command's help and in
    the README): `0` success, `1` an API or other error (the daemon's
    `ApiError` printed as `pat-a-mat: <code>: <message> (HTTP <status>)`, an
    unreachable Factory, a missing token, an unreadable prompt file or archive,
    an unwritable export), `2` a wrong command line. Argument validation happens
    **before** the token is read or a connection is resolved (the client is
    created lazily), so a usage error is exit 2 even with no daemon and no token
    file.
  - **`--json`** puts exactly one JSON document on stdout and keeps diagnostics
    on stderr (`JSON.parse(stdout)` is asserted). On an API error with `--json`,
    the `ApiError` document itself is the document on stdout and the human line
    goes to stderr (exit 1). A local error (usage, unreachable, missing token)
    writes nothing to stdout.
  - **Getting started cheaply:** a Session whose faux turns only call control
    tools (`submit_result` / `accept_result`, `--auto-approve`) starts no
    Container and completes in under a second, so launch-flag tests are cheap
    (`test/cli-e2e.test.ts` launches nine such Sessions in ~5 s). One faux script
    file serves several Sessions: `consumed` starts at 0 per Agent transcript.
  - **Timings and flakiness (honest record).** The new tests are 12 in
    `test/cli.test.ts` (~12 s alone: the five ticket 02 subprocess tests, the
    help/table tests and the 21 usage-error runs are ~200 ms each) and 4 in
    `test/cli-e2e.test.ts` (~17 s alone on a quiet host, `real` ~5 s of that the
    two daemon starts). Full `--test-concurrency=2` runs: **413 s** (317 tests,
    green, load ~3), **584 s** (317, one pre-existing timing failure:
    `test/environments-cache.test.ts` "an aborted Session leaves no cache
    directory behind" hit its 32 s cap at load 7 — it passes alone in 3.4 s and
    is untouched by this ticket), **~590 s** (318, 15 failures from a host stall
    at load 8.7: daemons did not print anything within the helper's 20 s start
    timeout — including seven pre-existing files), then **531 s** and **573 s**
    (318, green, back to back, load ~3). Before ticket 16 the same suite was
    302 tests in 299–380 s, so the new tests add ~30 s and the rest of the
    spread is the shared host.

- **17 (read before 30, 11/R1, and anything that adds a CLI command or a
  Dashboard page; the user-facing docs are `README.md` → "Install the service"
  and "First-run setup" and `docs/v2/api.md` → "First-run setup (ticket 17)"):**
  - **Where the code is:** `src/service/spec.ts` (`ServiceSpec`, `serviceSpec`,
    `BIN_PATH` = `bin/pat-a-mat.ts`), `src/service/systemd.ts` (`systemdUnit`,
    `systemdUnitDir`/`systemdUnitPath`, `systemdQuote`, `SYSTEMD_ENABLE_COMMANDS`),
    `src/service/launchd.ts` (`launchdPlist`, `LAUNCHD_LABEL = "dev.pat-a-mat.daemon"`,
    `launchdAgentDir`/`launchdAgentPath`, `xmlEscape`), `src/service/install.ts`
    (`installService`, `runCommand`), `src/cli/service.ts` (`installServiceCommand`,
    `defaultPlatform`, `parsePlatform`), `src/setup/podman-check.ts` (`checkPodman`,
    `PodmanProbeOptions`), `src/setup/service.ts` (`SetupService`, `SETUP_STATE_SETTING =
    "setup.state"`, `GIT_IDENTITY_NOTE`), `Factory.setup`, routes in
    `src/daemon/server.ts` (`/api/setup`, `/api/setup/check`, `/api/setup/complete`),
    `web/src/views/SetupView.tsx`, `web/src/App.tsx` (`#/setup` + the redirect),
    `web/src/views/SettingsView.tsx` (`open-setup-wizard`).
  - **The data directory rule is one function** (`resolveHome` in
    `src/daemon/paths.ts`: `--home`, `PAT_A_MAT_HOME`, `$XDG_DATA_HOME/pat-a-mat`,
    `~/.local/share/pat-a-mat`) and `defaultHome`/`homeDirectory` now read `HOME`
    from the `env` they are given (before, `os.homedir()` read `process.env` even
    when a synthetic env was passed — a test passing `{ HOME: "/home/operator" }`
    got the runner's home). The daemon, the CLI's token lookup, the setup state
    and the generated service file all go through it. `test/pat-a-mat-home.test.ts`
    asserts a daemon on a temp home writes only inside it (`factory.db`, `token`,
    `secrets.json`, `environments/`, …), that the CLI finds its token through
    `PAT_A_MAT_HOME`, that the default data directory and the real service
    directories are untouched, and that the unit/plist carry the resolved home.
  - **The first-run redirect and the existing Dashboard tests.** `App.tsx` fetches
    `GET /api/setup` once per unlock and, when `needed` is true **and the page
    landed on the overview** (`window.location.hash` empty — a deep link such as
    `#/sessions/<id>` or `#/providers` is left alone), navigates to `#/setup`. So
    every test that opens `daemon.url` on a fresh temp home and waits for the
    overview would have landed on the wizard. **14 tests in 13 files were adapted**
    and no assertion was weakened: each calls the new
    `test/helpers/daemon.ts` `completeSetup(daemon)` (a `POST /api/setup/complete
    { skipped: true }` — exactly what the wizard's "Skip for now" does) before the
    first `page.goto`: `dashboard-control`, `dashboard-environments`,
    `dashboard-lazy`, `dashboard-lifecycle`, `dashboard-notifications`,
    `dashboard-providers`, `dashboard-retention`, `dashboard-secrets`,
    `dashboard-session`, `dashboard-skills`, `dashboard-sources`,
    `dashboard-usage`, `disk-guard-e2e`. (The five files with a shared
    `unlock(page, url, token)` helper call it inside that helper; the rest call it
    once before the first goto. `dashboard.test.ts` needs nothing: it only checks
    the header.) `test/setup-browser.test.ts` is the test that exercises the
    redirect itself. **A new Dashboard test on a fresh home must do the same.**
  - **`needed` is derived, not only remembered:**
    `needed = (no setup.state record) && !(a Provider other than the built-in faux
    one has hasKey && at least one Environment has built)`. Finishing or skipping
    writes `setup.state` = `{ completedAt, skipped, podmanOk }` in the settings
    table. `missing` = the ids of the non-optional steps that are not done. The
    `git-identity` step is `optional: true`, `done: false` forever and stores
    nothing.
  - **For 30 (Git identity):** the step that is not built yet lives in
    `GIT_IDENTITY_NOTE` (`src/setup/service.ts`) and is rendered by
    `SetupView`'s `setup-git-identity-step` panel; the step is computed in
    `SetupService.#statusFrom`. Making it real means: a Settings block (bot
    account + a token as a **Secret**, like `SMTP_PASSWORD`), `done` from whether
    one is stored, the wizard form in place of the note, and the credential helper
    / `SourceOptions.credentials` wiring from tickets 07/09. The README's
    "First-run setup" and `docs/v2/api.md`'s `git-identity` row both say
    "Not built yet … (ticket 30)" and must change with it.
  - **For R1 (first-run + smoke tests):** the steps a fresh Factory needs are
    now explicit in `GET /api/setup` — R1's smoke test can assert `needed: false`
    and `missing: []` after configuring a Provider with a key and building the
    default Environment. A Podman check that fails is *reported*, never blocking:
    `test/setup-api.test.ts` and `test/setup-browser.test.ts` cover the failing
    probe with `PAT_A_MAT_PODMAN=/nonexistent/…` (no new env var was needed).
  - **For 16 / a new CLI command:** `install-service` is in the command table with
    `daemon: false` (so it takes no connection options and no `--json`) and is
    dispatched in `src/cli.ts` **before** `clientCommand`; `test/cli.test.ts`'s
    `DOCUMENTED_COMMANDS` gained it (the help/table tests then cover it). A local
    command of its own needs the same two edits. Its options are `--home`,
    `--platform <linux|darwin>`, `--target-dir <dir>`, `--print`, `--no-enable`;
    `test/service-install.test.ts` exercises every one of them with a recording
    `systemctl`/`launchctl` stub first on `PATH`.
  - **The service file never carries a credential** (`test/service-unit.test.ts`
    writes a sentinel token and a sentinel Secret into the data directory and
    asserts neither appears in the unit or the plist — and that the words "token"
    and "secret" do not appear at all). Keep it that way: the unit names paths.
  - **The real service directories are guarded by the suite itself:**
    `test/helpers/service-dirs.ts` snapshots `~/.config/systemd/user` and
    `~/Library/LaunchAgents` at the start of the run (`test/global-setup.ts`) and
    the teardown fails the run if they changed. Every `install-service` test runs
    in a temp directory (`--target-dir`, or `XDG_CONFIG_HOME` / `HOME` in the
    child's environment, so even the *default* path lands in a temp directory).
  - **`systemd-analyze` and `python3` on this host (honest record):**
    `systemd-analyze` **was already installed** (systemd 255,
    `/usr/bin/systemd-analyze`; nothing was apt-installed for it). `verify` on a
    unit generated into a temp dir exits 0 with **no output at all** (asserted
    empty). It does check that the `ExecStart` binary exists, so the test
    generates the unit with `process.execPath` and the real `bin/pat-a-mat.ts`.
    Both `systemd-analyze` and `python3` (3.12, `plistlib`) are probed first and
    the test `t.skip`s with a `t.diagnostic` line when they are missing — on this
    host nothing was skipped. There is no `launchctl` or `plutil` on Linux: the
    plist is validated by `plistlib` (which round-trips paths with spaces, `&`
    and `'`) and by the exact-text snapshot.
  - **Gotchas:** (1) `install-service` prints the unit with `--print` and writes
    *nothing* else (not even `<data dir>/logs`); with `--platform darwin` it
    creates `<data dir>/logs` because the agent's `StandardOutPath` points there
    and launchd does not create it. (2) When `systemctl --user` cannot reach a
    user manager (this container has no systemd user session) the file stays
    written, the two commands go to **stderr** and the command still exits 0.
    (3) `--target-dir` never enables anything, whatever else is passed. (4) The
    Podman check does **not** run `podman info` (0.84 s on this host, and
    `GET /api/setup` is read on every Dashboard load): it runs `podman --version`
    (7 ms) plus filesystem checks for `/etc/subuid`+`/etc/subgid`, `/dev/fuse` +
    `fuse-overlayfs` on `PATH`, and Podman's rootless storage directory. If a
    later ticket wants the storage *driver* reported, add it to
    `POST /api/setup/check` only. (5) `GET /api/setup` is called once per unlock
    by the Dashboard — keep it cheap. (6) `SetupView` reads `GET /api/providers/catalog`
    and `GET /api/environments` itself; it builds the Environment whose id is
    `default` (else the first one). (7) The wizard's provider form only adds a
    **catalog** Provider — a custom endpoint is still the Providers page's.
  - **Timings (honest record).** New test files: `test/service-unit.test.ts` 7
    tests (~0.15 s), `test/service-install.test.ts` 9 tests (~2.7 s: 14 CLI
    subprocess runs at ~200 ms), `test/setup-api.test.ts` 4 tests (~6.7 s, one
    default-Environment build), `test/setup-browser.test.ts` 2 tests (~5.9 s: two
    daemons, Chromium, one Environment build), `test/pat-a-mat-home.test.ts` 3
    tests (~2.3 s) — 25 new tests, ~18 s of test time, and the adapted Dashboard
    tests add one cheap `POST /api/setup/complete` each (the suite went from 318
    to 343 tests).
  - **The host's disk made the suite unusable for a while (read this, R1).** This
    shared host's root filesystem went from ~19 GiB free to **0 bytes free** while
    another run on it was compiling: three full `npm test` runs failed wholesale
    with `409 disk_guard_active` (the disk guard's default threshold is 10 GiB and
    every test daemon's data directory was on that filesystem) and one died of
    `ENOSPC`. Two things helped and are worth keeping in mind: `PAT_A_MAT_TEST_HOME_ROOT`
    exists in `test/helpers/daemon.ts` but only for homes the helper makes (several
    existing tests create a home directly under `os.tmpdir()`), so the lever that
    covers **all** of them is **`TMPDIR`**: `TMPDIR=/dev/shm/tmp npm test` puts
    every temporary data directory on the 62 GiB tmpfs, which also takes the disk
    guard out of the picture. The four green full runs reported here (343 tests:
    **333 s** at load ~3, then **154 s**, **155 s** and **160 s** at load ~1.5–2,
    the last after the final change) all used that `TMPDIR`; the
    same suite at load 22–35 flaked on the timing-sensitive files
    (`container-lifecycle`, `idle-monitor`, `dashboard-lazy`,
    `notifications-e2e`) exactly as earlier tickets recorded. Nothing in the
    committed code depends on `TMPDIR`.
  - **Fixed a pre-existing flake:** `test/secrets-redact.test.ts`'s
    "Replacing a value keeps createdAt and moves updatedAt" compared two
    millisecond timestamps taken microseconds apart and failed ~40% of runs (5
    runs in a row confirmed it). The test now waits 5 ms before the replace; the
    assertion is unchanged.

- **R1 (read before 18 and anything that touches the event views, the tests or the docs):**
  - **The event views are now four.** `overview`, `session`, `transcript` and
    **`inbox`** (`EventView` in `src/schema.ts`). `notification` and `notice`
    events reach an `inbox` subscription and **no other** — ticket 15 had
    broadcast them to every subscription, which broke ticket 11's per-view
    isolation and ADR-0005's sentence; R1 gave them a view. The Dashboard's
    shell (`web/src/App.tsx`) subscribes to `inbox` on every page beside the
    view the page uses, so the needs-you badge, the owner-notice banner and the
    browser notifications still work everywhere. `EventClient.subscribe` is
    refcounted now (`#wanted` holds `{view, callers}`), so the shell and the
    inbox page can hold the same view. **For 31/32/33:** a new `FactoryEvent`
    kind must be matched in `EventConnection.#matches` (`src/daemon/events.ts`)
    and named in the `EventView` doc comment; a GitHub event about one Session
    goes to `overview`, that `session` and its `transcript` views as
    `session`/`session.removed` do, not to `inbox` unless the inbox follows it.
  - **Test-only disk-guard cap.** `PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES`
    (`testDiskGuardCap` in `src/storage/disk.ts`) caps the threshold the guard
    compares free space against — 1 MiB, set by `test/helpers/daemon.ts`
    (`baseEnv`, `TEST_DISK_GUARD_ENV`) for every daemon a test starts. It can
    only lower the threshold, never changes the Setting (`GET /api/settings`
    and `GET /api/storage` still report the Operator's value), disables
    nothing, and is ignored when a Factory was handed a **fake free-space
    probe** (`FactoryOptions.freeSpace`) — which is how the disk-guard tests
    drive it. **A test suite no longer depends on the host's free disk space**:
    the suite has been run green with `TMPDIR` on a filesystem with 2.6 GiB
    free (under the 10 GiB default). In-process daemons that use the **real**
    probe must pass `...TEST_DISK_GUARD_ENV` in their `env`
    (`test/container-lifecycle.test.ts`, `test/dashboard-notifications.test.ts`
    first test, `test/idle-monitor.test.ts` do). A new in-process daemon test
    that launches Sessions should do the same.
  - **Waits.** `waitFor` (`test/helpers/daemon.ts`) and `waitForStatus`
    (`test/helpers/session.ts`) default to **120 s**, `startDaemonProcess`
    gives the daemon **60 s** to print `listening on`, `until` in
    `test/idle-monitor.test.ts` 10 s and `waitForQueued` in
    `test/provider-limits.test.ts` 90 s. All of them poll a condition; the
    bound only decides how long a stuck test waits. Do not add fixed
    `settle(ms)` before a *positive* assertion — wait for the thing.
  - **`daemon.close()` removes the running marker only when it is still the
    one this daemon wrote** (`removeRunningMarker(file, ours)`), so a second
    daemon on the same data directory keeps its own. `startDaemon` builds the
    marker object once and passes it to both.
  - **The vocabulary check.** `bash scripts/v2/check-glossary.sh` (exit 1 and
    `file:line` on a hit; exclusions listed at the top of the script and in its
    comment) runs in the suite as `test/glossary-check.test.ts`. Add a pattern
    there when a new avoided term shows up; a doc that *quotes* an avoided term
    (SPEC, tickets) is excluded by path, so paraphrase in `PROGRESS.md` and the
    ADRs.
  - **The M1 smoke run.** `docs/v2/smoke-test.md` is the step-by-step run
    (setup → launch → watch → inbox → pause/resume → Final approval → export →
    archive → inbox/overview) and `node scripts/v2/smoke-run.mjs` performs it
    against a real daemon and Chromium with the faux Provider. Re-run it after
    a change to the Dashboard's launch or retention paths (it takes ~2 minutes
    and cleans up after itself).
  - **Removed in R1 (do not re-add):** the unused exports `FIRST_EVENT_SEQ`,
    `DEFAULT_ENVIRONMENT_NAME`, `notificationSubjectOf`, `sessionIdOfItem`,
    `APPROVAL_ITEM_PREFIX`, `BLOCKED_ITEM_PREFIX`, `NOTICE_ITEM_PREFIX`,
    `NOTIFICATION_ID_PREFIX`, `resetFuseMechanism`, `redactorOf`,
    `SETUP_STEP_IDS`, `isApprovalItemId`, `isBlockedItemId`,
    `metadataOfDiscovered`, `fetchNotifications`, plus a handful of unused
    imports. None was named as a seam in any note for 18–34. The id prefixes
    (`approval:`, `blocked:`, `notice:`, `ntc_`) are still the literal strings
    in `notifications/service.ts` and `daemon/store.ts`; the Dashboard uses
    `fetchInbox`, not `fetchNotifications`.
  - **Repeating the dead-code sweep in R2:** `npx tsc -p tsconfig.json --noEmit
    --noUnusedLocals` (and the same for `web/tsconfig.json`) finds unused
    imports and locals; it does **not** find an exported symbol nothing
    imports, so also scan for exported names with no reference outside their
    own file (R1 used a 30-line Python scan over src, web/src, bin, scripts and
    test). Both were clean at the end of R1.
  - **Test counts and timings (honest record).** 347 tests (343 + 4: the
    running-marker unit test, the disk-guard cap test, and the two glossary
    tests). Final full runs on the submitted tree, `--test-concurrency=2`,
    `TMPDIR=/dev/shm/tmp`: four green runs in a row — 211 s at load 2–6,
    **155 s** at load 0.05–3.3, **153.2 s** and **153.7 s** at load 0.4–1.9
    (the last two on the submitted tree; a seventh run after the review's
    follow-up was 155.7 s). `cd v1 && npm test` stays
    **229**. Host load dominates: the same suite was 211 s at load 2–6 and
    163 s at load 1.4–2 in earlier runs of this session.

- **18 (read before 19, 20, 21, 22, 32 and anything that launches a Session; the guide is `docs/v2/workflows.md`, the API in `docs/v2/api.md` → "Workflows and Agent definitions (ticket 18)", the decision in ADR-0007):**
  - **Where the code is.** `src/workflows/types.ts` (SlotSpec, ViewRequest, WorkflowHost, AgentState/FinalApprovalState/TerminalState, WorkflowDefinition), `src/workflows/engine.ts` (`runWorkflow`, `PhaseRequest`, `WorkflowEngineHost`, `nudgeMessage`, `MAX_NUDGES`, `validateWorkflowDefinition`, `WorkflowDefinitionError`), `src/workflows/one-shot.ts` (the one-shot definition, its six control tools, its messages; replaces `src/sessions/one-shot.ts`, deleted), `src/workflows/registry.ts` (`BUILTIN_WORKFLOWS`, `WorkflowRegistry`, `workflowInfoOf`), `src/agents/definitions.ts` (`AgentDefinitionService`, frontmatter parser/serializer, CRUD, seeding), `src/agents/bundled.ts` (the five bundled definitions), `src/sessions/manager.ts` (the Factory side of the engine: `#workflowHost`, `#runPhase`, `#openPhaseView`, `#openScratchOverlay`, `#resolveBindings`, `#resumeSlots`, `#fallbackBindings`, `#definitionBody`, `#run`), `src/sessions/control-tools.ts` (`BindControlToolsOptions.role`), `src/sessions/caches.ts` (`openAgent(slot, only)`), `src/daemon/store.ts` (migration 13, `sessions.bindings`), `src/daemon/server.ts` (`handleAgentDefinitions`, `/api/workflows`), `web/src/views/AgentsView.tsx`, `web/src/views/SessionsView.tsx` (workflow + per-Slot binding controls).
  - **A state's id IS the Session status.** The engine writes a state id with `setStatus`; there is no second `stateId` column. Adding a Workflow's states means adding their ids to `SessionStatus` in `src/schema.ts` (the DB column is TEXT and accepts them; the API schema must list them before HTTP responses validate). `WorkflowName` still only has `"one-shot"`; adding a Workflow's name there is what enables the CLI's `--workflow`; `WorkflowRegistry` throws at start-up if the union and the built-ins disagree.
  - **Engine API for 19/20/21/32.** A Workflow is `WorkflowDefinition<D>`: `slots` (id, role, name, `overlay: "persistent" | "scratch"`, optional `notes`), `controlTools: ControlToolSpec[]` (roles, TypeBox parameters, accepted text), `defaultBindings?: Record<slot, {definition}>`, `initialState`, `initialData()`, `states`, optional `result(data)` for notifications. An `agent` state: `slot`, `legal`, `opening({data,prompt,visit,host}) → {purpose,text}`, optional `view(data)` (`slot` | `scratch {id,label}` | `review {checkpoint, notes?}`), optional `validate(tool, params, {data,prompt,host})`, `transition({data,handoff,host,prompt,autoApproveFinal}) → nextStateId` (mutate `data`, call effects). A `final-approval` state: `log`, `onApproved`. A `terminal` state: `outcome`, `message?`, `log?(...)`. Effects on `host` (`WorkflowHost`): `checkpoint(slot,{key,label})` (idempotent by key), `integrate(slot)` (fast-forward all of that Slot's persistent-overlay Checkpoints; throws `Integration Conflict: ...`), `deleteNotes(name)`, `installSkill(proposal)`, `skillLookup(name)`, `validateSkillProposal(params)`, `log(line)`. **Replay contract:** every transition re-runs after a restart, so `data` must be rebuilt by the transitions from `initialData()`, effects must be idempotent and transitions must be deterministic. `runWorkflow` starts again from `initialState` on recovery; a phase whose handoff is in the transcript is answered from it (`#runPhase` checks `inspectPhase` first and skips opening the view).
  - **For 19 (planned one-shot):** add a `WorkflowDefinition` with the plan states (plan written in chunks: `begin_plan`, `add_plan_tasks`, `submit_plan`; reviewer plan approval and per-task approvals; `propose_plan_amendment`); control tools are just more `ControlToolSpec`s with the reviewer/worker Roles. When the worker's persistent Overlay is checkpointed between tasks, call `host.checkpoint(slot, {key, label})` with a unique key per round and `host.integrate(slot)` at acceptance (it integrates every Checkpoint of that overlay in order). Add new `TranscriptPurpose` values in `src/schema.ts` if you need new purposes (the opening's purpose is what recovery matches: each visit's opening purpose must be deterministic from `data`). New session statuses go in `SessionStatus`; `web/src/format.ts` `statusLabel` renders `_` as space; add a badge CSS class if it needs one.
  - **For 20 (multi-task):** an orchestrator Slot is `{ id: "orchestrator", role: "orchestrator", overlay: "scratch" (or "persistent" when orchestratorWrites) }`; the bundled `orchestrator` definition is read-only by default (`allowedTools`: list_dir/read_file/grep/read_image). A `propose_subagent` control tool with `{workflow, brief, tier?}`: the engine does not spawn anything today — T20 adds spawning to the engine/Fatory; `runWorkflow` is per Session and one active phase at a time, so parallel subagents need either nested `runWorkflow` runs (each in its own Sandbox subdir/overlays, sharing the Session store — see `SessionCaches.openAgent` and `sandbox.openOverlay`) or a scheduler above `runWorkflow`. Tiers are named binding sets at launch: extend `LaunchSessionRequest` with e.g. `tiers` mapping tier name → per-Slot bindings and resolve them in `#resolveBindings` (`ResolvedSlotBinding` already carries everything an Agent needs). A Subagent inherits the Session's Secrets grants (`running.grants`), `/skills` view (`sessionSkillsDir`), and bindings; it must NOT call `createSandbox` again (ticket 07 note). `FactoryOptions.workflows` is the seam for registering a Workflow in tests without the schema union.
  - **For 21 (parallel Subagents, integration):** `host.integrate(slot)` integrates the Slot's persistent overlay in Checkpoint order and excludes the Session's derived paths (`running.derivedPaths`, the union of every Slot Environment's Cache paths). T21's integration worker resolves a Conflict: open its `/sandbox` on a view with both versions (fast-forward failed, so the Checkpoint is not in the stack: `sandbox.openOverlay` over the stack plus the conflicting Checkpoint could be a new ViewRequest kind — add it to `ViewRequest` and `#openPhaseView`). Notes: the reviewer's Notes belong to the reviewer Slot (`slot.notes = "reviewer"`); `deleteNotes` is called by the Workflow's accept transition today — with several workers/reviewers, give each reviewer instance distinct Notes names or delete at the right point. `integrate` currently refuses to exclude `.gitignore`d paths: T21 adds that predicate to `exclude` in `#workflowHost` (next to `isDerivedPath`).
  - **For 22 (tree limits, token budget):** engine-level policy around `runWorkflow` (in `#runPhase` / the host), not in a Workflow: depth, concurrent agents, total spawned, rejections; the token budget pauses with `store.setSessionPaused(id, true, "token_budget")` and raises `session_blocked` (see ticket 15's notes; `PauseReason` already has `token_budget`).
  - **For 32 (planner):** the bundled `planner` definition is role `planner` (read-only tools). A planner Workflow's Slot `{ id: "planner", role: "planner", overlay: "scratch" }`; the sessions' GitHub steps are T31's.
  - **Bindings for 16 (CLI) / 11 (Dashboard):** `POST /api/sessions` takes `workflow`, `bindings: { <slot>: { definition, model?, environment?, skills? } }`; `Session.bindings` (array in Slot order: `slot, role, definition, model, environment, image, skills, allowedTools`); `Session.environment`/`image` are the first Slot's. Errors: `missing_slot_binding`, `unknown_agent_definition`, `invalid_agent_definition`, `role_mismatch`, `invalid_request` (unknown Slot key in `bindings`), plus the existing `unknown_skill`, `unknown_environment`, `environment_not_built`, `provider_not_configured`, `unsupported_model` — all before any Session/Sandbox/upload/Container is created. CLI does not expose `--binding`/`--workflow-binding` yet (only `--workflow`); a later CLI ticket adds per-Slot flags by sending `bindings`. Dashboard: `#/agents` (nav `nav-agents`), test ids `agents-panel`, `agent-definition` (`data-definition-id`, `data-role`, `data-bundled`), `agent-definition-open`, `agent-definition-name`, `agent-definition-role`, `agent-definition-bundled`, `agent-definition-updated`, `agent-definition-problems`, `agent-definition-problem`, `new-agent-definition`, `agent-editor`, `agent-editor-id`, `agent-id`, `agent-name`, `agent-role`, `agent-model`, `agent-environment`, `agent-skills`, `agent-skill-<name>`, `agent-allowed-tools`, `agent-tool-<tool>`, `agent-body`, `save-agent-definition`, `delete-agent-definition`, `reset-agent-definition`, `agent-cancel`, `agent-error`, `agent-notice`, `agent-editor-empty`. Launch form: `launch-workflow`, `launch-slot-bindings`, `launch-slot-<slot>` (`data-slot`, `data-role`), `launch-slot-<slot>-definition`, `launch-slot-<slot>-model`, `launch-slot-<slot>-environment`, `launch-slot-<slot>-skills`. The form lists only definitions whose Role matches the Slot; it always sends `workflow` and a `bindings` entry per Slot (empty override fields are left out).
  - **Agent definitions for 30/31:** `AgentDefinitionService` (`factory.agentDefinitions`) seeds `<home>/agent-definitions/<id>.md` on every start (missing bundled files only — an edited file is never overwritten); bundled ids are `worker, reviewer, orchestrator, planner, integration-worker`; `bundled` is true by id, so a bundled definition cannot be deleted (`409 bundled_definition`) but can be edited and `POST .../reset` restores it. A definition is `{ id, name, role, skills, allowedTools, model, environment, body, bundled, createdAt, updatedAt }`; `GET /api/agent-definitions` returns `{ definitions, problems }` where a malformed file is `{ file: "agent-definitions/<id>.md", message: "agent-definitions/<id>.md: line N: ..." }`; `PUT` / `POST .../reset` repair a malformed file. `allowedTools` filters only the **generic** tools (`AGENT_GENERIC_TOOLS`); the Workflow's control tools are always bound. The system prompt is `definition.body` + `## Environment` + `## Skills` (only the Slot's skills) and is recorded once as the transcript's first entry: edit a definition and running/recovered Sessions keep their prompt (the replayed history's system entry wins over the definition; `#openAgent` uses `#definitionBody` only when there is no system entry yet). A pre-ticket-18 Session row (no bindings) gets `#fallbackBindings` (Workflow defaults + the Session's model/environment) on recovery.
  - **Per-Slot environments/skills/model:** `#resolveBindings` resolves each Slot independently and records it in `sessions.bindings`; a Session's Agents can run in different images and with different models (`agents.model` is the effective per-Slot model; `Session.model` stays the launch's model string). The Session store is created with the **union** of every Slot Environment's Cache paths as derived paths; `SessionCaches` holds the union and `openAgent(slot, only)` mounts only that Slot's Environment's paths (the shared-cache index is the union index; `c0` may belong to one Environment and `c1` to another — `discardAgent(slot)` loops all indices harmlessly). `running.slots` holds each Slot's `{ binding, environment, image }`; `AgentRun` has `environment`, `image`, `spec`.
  - **Skills semantics (per Slot, but a Session-wide `/skills` view):** effective Slot skills = launch `skills` (apply to every Slot) + (`binding.skills` ?? `definition.skills`); `Session.skills` records the union installed into `<home>/sessions/<id>/skills/`; each Agent's prompt lists its own Slot's skills plus anything added to `Session.skills` at runtime (`slotSkillListing`). A runtime-approved skill still appears in every Slot's prompt after a recovery (the Session-level ones are indistinguishable from runtime ones) and is announced by message in a live run.
  - **Other behaviour notes.** A failed or aborted turn (stopReason error/aborted with empty content) recorded at the end of a transcript is now dropped from the replayed model context (`#openAgent`: `while (isFailedTurn(history.at(-1))) history.pop()`), because pi refuses `continue` when the last message is an assistant failure (a graceful daemon shutdown mid-stream used to leave such a turn and made recovery fail). `inspectPhase` is unchanged. `MAX_NUDGES` moved to `src/workflows/engine.ts`; `MAX_REVIEW_ROUNDS` to `src/workflows/one-shot.ts`. The daemon log line on launch keeps its old text and appends `; slots worker=worker[faux/m1] reviewer=reviewer[faux/m1]`.
  - **Tests added (21):** `test/workflow-engine.test.ts` (10: engine with a fake host, the probe Workflow, recovery replay, the one-shot state machine incl. skill flow and auto-approve, `bindControlTools` illegal moves, nudge text, definition validation, registry/schema agreement), `test/workflows-generic.test.ts` (2: a real in-process Factory with a fake ContainerRuntime and the probe Workflow — launch validation errors, illegal tool correction, nudge, custom effect; a `Factory.close()` + `Factory.recover()` restart replay), `test/agent-definitions.test.ts` (7: parser, service seeding/CRUD/corrupt files, bundled content, the REST API and `/api/workflows`), `test/slot-bindings-e2e.test.ts` (1 big daemon test: custom reviewer definition used end to end incl. one real `list_dir` tool call in the reviewer's Container, refusals before side effects, definition defaults, binding overrides, prompt fixed at launch), `test/dashboard-agents.test.ts` (1 Playwright test: `#/agents` list/edit/reset/create/delete and launch with the custom reviewer selected). Existing fixtures adapted: `test/events-hub.test.ts`'s `sessionOf` gained `bindings: []`. No assertion was weakened.
  - **Suite after 18: 368 tests (347 + 21), all green on two consecutive full runs on the committed tree** — `npm test`, `--test-concurrency=2`, load average ~2.7–3.6 on this shared host: **640 s** and **584 s** (R1's 347 tests ran in ~155 s earlier at load 0.05–3.3, so the host has been slower this session; the 21 new tests themselves add ~25 s of user time). `cd v1 && npm test` stays **229** (1.9 s). `node scripts/v2/smoke-run.mjs` passes in 21 s after the launch-form change (a Session launched from the form, with the new workflow/slot controls defaulting to the bundled bindings). No Containers, images (besides the pre-existing `debian:stable-slim`), FUSE mounts, temp data directories or stray daemons were left behind after the runs.
  - **Gotchas:** the faux trace records a system message as `{role:"system"}` only (no `text`) — assert prompt text on transcript entries, not trace lines. `locator.evaluateAll` needs a real function, not a string expression. An in-process `Factory` with a `ContainerRuntime` fake needs `imageExists`, `ensureEnvironment` and `buildImage` (the default Environment is built on demand by `resolveForLaunch`) plus `create`/`removeSessionContainers` stubs — faux turns that only call control tools never call `create`. `createSandbox`/`openOverlay` still need the host's fuse-overlayfs (available here). In `test/slot-bindings-e2e.test.ts` the alt Environment is built once through `POST /api/environments/alt/build` (debian base already pulled by the global setup). `AgentDefinitionService` writes files atomically with mode 0600 in a 0700 dir; a test may hand-edit them while a daemon runs and the API sees the change at once.


- **19 (read before 20, 21, 22, 32 and anything that adds a Workflow with a task list; the flow is annotated in `docs/v2/workflows.md` → "The planned one-shot flow, annotated", the API in `docs/v2/api.md` → "The planned one-shot Workflow (ticket 19)"):**
  - **Where the code is.** `src/workflows/planned-one-shot.ts` (the definition, its eleven control tools, its messages, `PlannedOneShotData`, `MAX_PLAN_ROUNDS`, `MAX_TASK_ROUNDS`), `src/workflows/plan.ts` (the Plan's model: `PlanTaskInput`, `PlanOperation`, `checkTaskFields`, `checkNewTasks`, `checkAmendment`, `applyAmendment`, `newPlan`, `currentTaskOf`, `taskById`, `unfinishedTasks`, `renderPlan`, `MAX_PLAN_TASKS`), `src/workflows/types.ts` (`WorkflowHost.savePlan`), `src/workflows/engine.ts` (the new authoring rule: a terminal state with outcome `completed` must be called `completed`), `src/workflows/registry.ts` (registered second), `src/schema.ts` (`WorkflowName` += `planned-one-shot`; `SessionStatus` += `worker_planning`, `reviewer_plan_review`, `worker_task`, `reviewer_task_review`, `reviewer_amendment_review`; `TranscriptPurpose` += `plan`, `plan-review`, `task-review`, `amendment-review`; new `PlanTaskId`, `PlanTaskStatus`, `PlanStatus`, `PlanTask`, `Plan`; `Session.plan`), `src/daemon/store.ts` (migration 14 `sessions.plan`, `setSessionPlan`, `parsePlan`), `src/sessions/manager.ts` (`toSession` carries `plan`; `#workflowHost` implements `savePlan`), `src/notifications/content.ts` (`acceptedResultFromTranscript` now reads `complete_task` too and skips calls that got a `Correction:`), `web/src/api.ts` (Plan types, `Session.plan`), `web/src/format.ts` (`progressLabel`/`reviewSummary` cases, `planStatusLabel`, `planTaskStatusLabel`, `planProgressLabel`), `web/src/views/PlanView.tsx` (new), `web/src/views/SessionView.tsx` (the Plan section replaces the empty state when `Session.plan !== null`), `web/src/styles.css`.
  - **The state machine.** `worker_planning` (worker; `begin_plan` / `add_plan_tasks` / `submit_plan`, purpose `plan`) **self-loops** on `begin_plan` and `add_plan_tasks` — one chunk is one visit — and goes to `reviewer_plan_review` (reviewer; `approve_plan` / `request_plan_changes`, purpose `plan-review`, a `scratch` view `planreview`) on `submit_plan`; `approve_plan` → `worker_task` (worker; `complete_task` / `propose_plan_amendment`, purpose `task`), `request_plan_changes` → `worker_planning` again; `complete_task` → `reviewer_task_review` (reviewer; `approve_task` / `request_task_changes`, purpose `task-review`, `{ kind: "review", checkpoint: data.checkpointId, notes: "reviewer" }`); `propose_plan_amendment` → `reviewer_amendment_review` (reviewer; `approve_amendment` / `reject_amendment`, purpose `amendment-review`, a `scratch` view `amendmentreview`); the last `approve_task` (or an approved amendment that leaves no task) deletes the Notes, integrates the worker's Overlay and enters `awaiting_final_approval` (or `completed` with `autoApproveFinal`). **There is no `submit_result` step**: the last approved task's `complete_task` call is the accepted result (`workflow.result` → `resultFromHandoff`), and the Plan is `Session.plan`. The Final-approval gate and auto-approve are the one-shot's.
  - **Two engine rules a new Workflow must obey** (learned here, written into `docs/v2/workflows.md`): (1) a state's `purpose` must be the same on every visit, because `inspectPhase` matches the purpose of the opening it is about to send; (2) two states of the **same Slot** must not share a legal tool, because recovery counts the handoffs of a state's legal tools in that Slot's whole transcript (the nth visit of a state is the nth accepted call of its legal tools). Both hold for the planned Workflow (`worker_planning` and `worker_task` have disjoint legal sets; the reviewer's three states are disjoint too). A self-loop state works because `visit` and the handoff count both advance by one per visit.
  - **The Plan model.** `{ version, status, title, summary, tasks: [{ id, title, description, acceptanceCriteria: [string], status }] }`; `status` ∈ `draft | in_review | changes_requested | approved`; a task's `status` ∈ `pending | in_progress | done | removed`. `version` is 1 from `begin_plan` and +1 per approved amendment. A task becomes `done` only on `approve_task` (it stays `in_progress` while under review). An approved `remove` keeps the task in the list as `removed`. `MAX_PLAN_TASKS = 20` counts tasks that are **not done** (pending + in progress); ids are `[A-Za-z0-9][A-Za-z0-9_-]{0,31}`, unique across the whole list (removed ones included). An amendment's `add` appends at the end; `modify`/`remove` of a `done` task is refused; one amendment names a task at most once. `renderPlan(plan)` is the single Plan-to-Markdown function for prompts, pinned in `test/planned-one-shot.test.ts`.
  - **Refusals have no side effects** (asserted e2e): a control tool the state's `validate` refuses never runs a transition, so no `savePlan`, no Checkpoint, no reviewer round, no model request beyond the scripted one. The messages are listed in `docs/v2/workflows.md`; the two the ticket names are `task "t2" is not the task you are on: the Plan's tasks are carried out in order, and task "t1" is not done yet.` and `task "t1" is done: a Plan amendment may not change or remove a finished task.`
  - **For 20 (multi-task) and 21 (parallel Subagents):** `Session.plan` is one Plan for the whole Session, and `PlanView` renders any `Plan`. A multi-task Workflow with several workers needs either a Plan per Subagent (a new field, or a `Plan` that grows a per-task owner) or its own structure — the reusable parts are the Plan's task shape and statuses, `renderPlan`, the `savePlan` effect and the Session page's Plan section (test ids below). Review rounds per task already exist here (`MAX_TASK_ROUNDS` per task, `MAX_PLAN_ROUNDS` per Plan — both per Session guards; 22's engine-level limits sit above them). The planned Workflow integrates **once at the end** (`host.integrate("worker")` integrates every Checkpoint of the worker's Overlay in order), so 21's integration worker will have to work per Checkpoint instead; the review view per task is a `{ kind: "review", checkpoint, notes }` request, which is the seam for that.
  - **For 32 (planner):** `renderPlan` is the Plan-as-tasks Markdown renderer; the planner Workflow produces GitHub issues instead and can copy the shape of `plan.ts` (a checked, versioned, renderable model) without `Session.plan`.
  - **For 22 (limits/budget):** the two round limits are Workflow-level (`MAX_PLAN_ROUNDS`, `MAX_TASK_ROUNDS` = 25, thrown from a transition, failing the Session). A token budget belongs in the engine host, as ticket 18 noted.
  - **For 16 (CLI):** `--workflow planned-one-shot` works with no CLI change (`WORKFLOW_NAMES` grew), and `--json` prints the Session's `plan`.
  - **For 11/R1 (Dashboard):** the Session page's Plan section (inside the existing `plans` container) has test ids `plan` (`data-plan-status`, `data-plan-version`), `plan-title`, `plan-summary`, `plan-status`, `plan-version`, `plan-progress` ("1 of 2 tasks done"), `plan-tasks`, `plan-task` (`data-task-id`, `data-status`), `plan-task-id`, `plan-task-title`, `plan-task-status` (`data-status`), `plan-task-description`, `plan-task-criteria`, `plan-task-criterion`, `plan-tasks-empty`. `plans-empty` is still there for a Session with no Plan (the one-shot). `skipsSessionPage` is still true for `one-shot` only, so a planned Session opens its Session page from the launch form. `progressLabel`/`reviewSummary` have cases for the five new statuses.
  - **Tests added (28):** `test/planned-one-shot.test.ts` (20: the whole state machine with a fake host incl. the three chunks, the amendment, the review-changes loop, a rejected amendment, auto-approve and the round limits; the recovery replay; every Plan/chunk/completion/amendment refusal incl. the `MAX_PLAN_TASKS` boundary; `applyAmendment`; `renderPlan` pinned; the binder's corrections; the nudge; registry/schema agreement; the `completed` terminal-state rule), `test/planned-one-shot-recovery.test.ts` (5: an in-process Factory with a fake ContainerRuntime restarted mid-Plan-chunks, mid-Plan-review, mid-task and with a pending amendment; then a real daemon killed with SIGKILL mid-Plan), `test/planned-one-shot-e2e.test.ts` (2: the real-Podman end-to-end Session with three chunks, two tasks, one approved amendment, two refusals and completion; and a Session whose only content is the two refusals, asserting the Plan, the Checkpoints and the request count did not move), `test/dashboard-planned.test.ts` (1 Playwright test: the workflow select, the Slot controls, the launch opening the Session page, and the Plan's per-task statuses moving live from `pending` to `in progress` to `done` and after the amendment). **Existing tests touched (all shape growth, no assertion weakened):** `test/events-hub.test.ts` `sessionOf` gained `plan: null`; `test/workflow-engine.test.ts`'s fake host gained `savePlan`; `test/cli.test.ts`'s `WORKFLOW_NAMES` assertion is now `["one-shot", "planned-one-shot"]`; `test/agent-definitions.test.ts`'s `/api/workflows` deep-equal lists the second Workflow; `test/usage-cost.test.ts`'s schema-version pin is 14.
  - **Gotchas.** (1) The Workflow's `data` is mutated in place, so a fake host that records `savePlan` arguments must snapshot them (`JSON.parse(JSON.stringify(plan))`), or every recorded Plan reads as the final one. (2) For a crash test in the middle of a phase, put the *same* scripted turn twice in a row at the crash point (once with `delayMs`): whether the aborted turn is recorded as an assistant entry decides which index the resumed Agent's faux `consumed` lands on, and both must make the same call. (3) A refused control tool's tool call is still in the transcript (only its tool result is an error), so `acceptedResultFromTranscript` now skips tool calls whose result is an error — otherwise a refused `complete_task` would be read back as the accepted result. (4) `sandbox.flatten()` at completion replaces the stack with one Layer, so a test cannot count Checkpoint Layers after a Session completes: count the `froze Checkpoint L…` daemon-log lines instead (a replay repeats them with the *same* id, so distinct ids are the Checkpoints). (5) The dashboard test needs the web build (`npm run build:web`, which `npm test`'s pretest does) — running a single dashboard test file without it serves the old bundle and the page never shows the new section. (6) A single-file run of `test/planned-one-shot-e2e.test.ts` leaves `localhost/pat-a-mat/env:*` and `debian:stable-slim` behind (no global setup), and an image left in Podman's store lands in the next full run's baseline — `podman rmi` it or run the file with `--test-global-setup=test/global-setup.ts`.
  - **Suite after 19: 396 tests (368 + 28).** Full `--test-concurrency=2` runs of this ticket (this host's load average swung between 1.4 and 27 while they ran): **479.7 s, 396/396 green** at load 1.4→17 (the implementation commit); **627.3 s, 395/396** at load 9.4 (the one failure was `test/recovery.test.ts`'s "a tool call that was in flight during a crash…" — the daemon did its work but the test helper's 60 s start timeout expired; the file passes on its own in 66 s); **575.4 s, 395/396** and **~700 s, 395/396** at load 19–27 (the one failure both times was `test/disk-guard.test.ts`'s "a daemon with the guard loop running exits promptly on SIGTERM": `{code: null, signal: 'SIGTERM'}` instead of `{code: 0, signal: null}`); and **two consecutive green full runs on the final committed tree**: **482.8 s** at load 3.5→12 and **472.1 s** at load 3.6→6.2, 396/396 each. **That second one was a pre-existing race, and ticket 19 fixed it** (see the decision entry): `serve()` in `src/cli.ts` installed its SIGTERM/SIGINT handlers *after* `await startDaemon(...)`, so a SIGTERM arriving between the `listening on …` line and the handler registration killed the process with the default action — 3 of 12 starts in a loop at load ~20. The handlers now go in before `startDaemon` and a signal that arrives while the daemon is still starting is acted on as soon as it is up (0 of 12 after the fix). The new tests themselves add ~30 s of wall time (`planned-one-shot.test.ts` 0.1 s, the recovery file ~11 s, the e2e file ~4 s, the Playwright test ~7 s). `cd v1 && npm test` stays 229 (1.9 s). `node scripts/v2/smoke-run.mjs` passes unchanged (the workflow select defaults to `one-shot`, so the smoke run's launch is the one-shot it was); `bash scripts/v2/check-glossary.sh` clean (217 files); `--noUnusedLocals` clean in both projects.

- **20 (read before 21, 22, 32, 11/R2 and anything that touches Subagents, Tiers, nested Agent ids or the multi-task Workflow; the author's guide is `docs/v2/workflows.md` → "The multi-task flow, annotated", the API in `docs/v2/api.md` → "Multi-task, Subagents and Tiers (ticket 20)", the decision in `docs/adr/0008-nested-workflow-runs-subagents-and-tiers.md`):**
  - **Where the code is.** `src/workflows/multi-task.ts` (`MULTI_TASK_WORKFLOW`, `MULTI_TASK_DEFINITION`, `MULTI_TASK_CONTROL_TOOLS`: `propose_subagent`, `submit_result`, `accept_result`, `request_result_changes`; messages `orchestratorTaskMessage`, `subagentOutcomeMessage`, `orchestratorChangesRequestedMessage`, `reviewerOverallMessage`; `MultiTaskData`, `MAX_ORCHESTRATOR_ROUNDS`), `src/workflows/types.ts` (`SlotSpec.overlay` += `"read-only"`, `ViewRequest` += `{ kind: "read-only" }`, `SubagentRequest`, `SubagentOutcome`, `WorkflowHost.validateSubagentProposal` / `runSubagent`, `WorkflowDefinition.verdict`), `src/workflows/one-shot.ts` & `planned-one-shot.ts` (their `verdict`), `src/workflows/registry.ts` (multi-task built-in), `src/schema.ts` (`WorkflowName` += `multi-task`; `SessionStatus` += `orchestrator_working`; `TranscriptPurpose` += `subagent-result`; `TierName`, `TierSlotBinding`, `Tier`, `SubagentResult`, `SubagentIntegration`, `Subagent`; `Session.tiers`, `Session.subagents`; `LaunchSessionRequest.tiers`), `src/daemon/store.ts` (migration **15**: `sessions.tiers`, `sessions.subagents`, `agents.subagent_id`; `SCHEMA_VERSION` 15; `setSessionSubagents`; `parseTiers`/`parseSubagents`; `AgentRow.subagentId`), `src/sessions/manager.ts` (`RunScope`, `newRunScope`, `agentKeyProblem`, `nestedAgentId`, `#scopeEffects`, `#rootHost`, `#runSubagent`, `#validateSubagentProposal`, `#childBindings`, `#resolveTiers`, `#openNotes`, `#saveSubagents`, `#updateSubagent`, `#agentViews`; `#run` and `#openAgent` now scope Agents by Agent key), `src/models/{model,faux}.ts` (`resolveModel` `slotName`, faux script instance keys), `src/container/managed.ts` (`setSandboxHost(host, readOnly)`), `src/daemon/server.ts` (`eventViewExists` accepts nested Agent ids), `web/src/api.ts` (the `Tier` and `Subagent` shapes, `Session.tiers`/`subagents`, `orchestrator_working`), `web/src/format.ts` (`orchestrator_working` cases), `web/src/views/SubagentTree.tsx` (new), `web/src/views/SessionView.tsx` (the Subagents section), `web/src/styles.css`.
  - **A Subagent is a nested `runWorkflow` call inside the parent's transition.** `host.runSubagent({ key, workflow, brief, tier? })` (not the workflow's own name: a Workflow passes a deterministic key, multi-task passes `String(data.proposed)` after incrementing it). The Factory builds the id `sa-<key>` at the root, `<parentId>-<key>` nested — **replay derives the same id**, and `runSubagent` is idempotent by id: a terminal record returns its stored outcome without running anything; an interrupted one is resumed (its Agents reopened by Agent id from their transcripts, its Overlays reopened by name `<subagentId>.<slot>`, Checkpoints by their keys). The child's prompt is the **brief**; its `autoApproveFinal` is **true** (its own reviewer's acceptance completes it; `awaitFinalApproval` is a no-op); its `setStatus` writes `Subagent.status` (not `Session.status`), and `#phase` does the same for an agent state. The parent passes the returned outcome into its `data` so a replay rebuilds it.
  - **Ids and paths.** An Agent's id (`AgentRun.slot`, `AgentRow.slot`, `TranscriptEntry.slot`, Container name suffix, `transcript`/`messages` route `{slot}`) is its Slot id at the root and `<subagentId>.<slot>` nested. `agentKeyProblem` enforces `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$`, no `/`, no `..`; `Factory.transcript`/`humanMessages`/`sendHumanMessage` refuse a bad id with `400 invalid_request`. Nested Agent rows get a deterministic id (`agt_` + 8 hex of sha256(sessionId:agentKey)) and `subagent_id` — so usage rows (`agent_id`) never split across a replay. Persistent Overlay ids and Notes names are prefixed `<subagentId>.` (names with dots are valid Overlay/Notes names: up to 64 chars — depth 6 leaves room). `Session.agents` is still the Session's own Slots; nested Agents are `Session.subagents[].agents`.
  - **Read-only.** A Slot with `overlay: "read-only"` gets a fresh throw-away Overlay over the current stack mounted **read-only** each phase (`#openScratchOverlay(..., true)`, via `ManagedContainer.setSandboxHost(host, readOnly)` → `--volume …:ro`); `ViewRequest` `{ kind: "read-only" }` does the same for a state (multi-task's reviewer, beside its Notes). `#humanTurnView` keeps a read-only Slot read-only for a human-message turn. Do not rely on `allowedTools` for the guarantee: the bundled `orchestrator` definition only allows read tools, and the test binds a custom orchestrator definition with every generic tool to prove the mount refuses writes (`Read-only file system`).
  - **Integration and Conflict.** Child scopes keep their own `overlays` map; `#scopeEffects.integrate` loops the scope overlay's `checkpoints`; inside a child a Conflict records `integration: "conflict"` + sorted `conflictPaths` on the Subagent (and breaks out of that integrate call — the conflicting Checkpoint and later ones are not applied; earlier Checkpoints of the same integrate call stay applied), does **not** throw; at the root it still throws `Integration Conflict: …`. A later `integrate` of an already-applied Checkpoint is `applied` (idempotent). A child that fails (or throws) is caught in `#runSubagent`: record `failed` + redacted `error`, its Agents `failed`, Session continues; only `SessionAborted`/`SessionClosed` propagate. `Subagent.integration` is `"none"` for a child that never integrated (a multi-task child owns no Overlay; its descendants record their own). **For 21:** allow several outstanding children (the loop is synchronous now), add `.gitignore` to the `integrate` `exclude` beside `isDerivedPath` (the single call is in `#scopeEffects`), and an integration worker for Conflicts (`Conflict` carries `conflictPaths`; the conflicting Checkpoint is still in the store, `sandbox.checkpointInfo(id)` works); an `orchestratorWrites` option gives the orchestrator Slot `overlay: "persistent"` and integrates it on acceptance.
  - **Tiers.** `LaunchSessionRequest.tiers: Tier[]` (max 20), `Tier = { name, bindings: Record<slotId, {definition?, model?, environment?, skills?}> }`. Validated by `#resolveTiers` at launch (name regex, unique, key regex, definition/model/Environment/skills; `400 invalid_request`/`unknown_agent_definition`/`unknown_environment`/`environment_not_built`/`unknown_skill`/`provider_not_configured`), persisted in `sessions.tiers`, returned in `Session.tiers`. Child bindings (`#childBindings`): definition = tier[slot] → Session binding same slot → Session binding same Role → child Workflow `defaultBindings[slot]` → the bundled definition named after the Role; model/environment/skills = tier → session-slot → session-role → definition defaults → Session launch model/environment (skills never fall to the Session launch list once a Session binding is used, the binding's resolved skills include them). A Role mismatch / unknown child Workflow / blank brief / unknown Tier / bad model / unbuilt Environment / unknown skill at `propose_subagent` is a `Correction:` from `state.validate` → `host.validateSubagentProposal` (reasons end with `.` so the binder's ` Nothing changed` concatenation reads right).
  - **Parent reviewer's context.** `reviewerOverallMessage` is built only from `SubagentOutcome` (id, workflow, depth, tier, status, result summary/report/artifacts, verdict, integration, conflictPaths, error) plus the prompt and the orchestrator's submission — never a child transcript, Notes or view. The sentinel test (`test/multi-task-e2e.test.ts`) puts an internal sentinel in the child workers' turns and asserts it never reaches the orchestrator's or any parent reviewer's transcript or faux trace, while the child's report and verdict do. `WorkflowDefinition.verdict(data)` (new, optional) supplies a child's verdict: one-shot = the accepting `accept_result` feedback, planned-one-shot = the last approved task's `feedback`, multi-task = its own reviewer's feedback.
  - **Faux script instance keys** (`src/models/faux.ts`): `agents[agentId]` first (nested Agent id `sa-1.worker`), else `agents[slotName]` (the Workflow Slot id, which is the top-level Agent id); each Agent's `consumed` is its own transcript's assistant count. The trace `slot` is the Agent id. Existing scripts/tests unchanged.
  - **API/Dashboard.** `Session.subagents` in every Session body and `session` event (the store listener publishes it via `setSessionSubagents`); `GET /api/sessions/{id}/agents/{agentId}/transcript` and `/messages` take nested ids; WS `transcript` view accepts nested ids (`eventViewExists`). Dashboard: `SubagentTree` under "Subagents" on the Session page — test ids `subagent-tree`, `subagent-tree-empty`, `subagent-node` (`data-subagent-id`, `data-parent`, `data-workflow`, `data-status`, `data-depth`, `data-integration`), `subagent-id`, `subagent-workflow`, `subagent-status`, `subagent-tier`, `subagent-integration`, `subagent-brief`, `subagent-result-summary`, `subagent-report`, `subagent-artifacts`, `subagent-verdict`, `subagent-error`, `subagent-agents`, `subagent-agent` (`data-agent-id`, `data-role`), `subagent-agent-link` (`data-agent-key`), `subagent-agent-status`, `subagent-children`. The launch form lists `multi-task` automatically from `/api/workflows`; it has no Tier controls and the CLI has no `--tier`/`--tiers` yet (tickets 16/R2 or a later CLI pass add them; the API accepts `tiers` today).
  - **For 22 (tree limits, token budget):** the plug-in point is `#runSubagent` (`running.subagents` and the parent's `RunScope`: depth = `parent.depth + 1`, count of non-terminal records for concurrency, total `running.subagents.length`) — refuse a spawn with a `Correction:` from `#validateSubagentProposal` or a brand-new validate hook, and pause with `PauseReason "token_budget"` from the usage hook. No limits are enforced in T20.
  - **For 32/30/31:** a planner Workflow could run as the Session itself or as a Subagent (its `planner` Slot role/binding resolves like any other; `verdict` absent = null). Projects/GitHub tickets: `Session.subagents` is the tree a PR-binding would attach to (each Subagent's own `result.artifacts` and `brief` name what it worked on; no PR fields yet).
  - **For 11/R2 (Dashboard/smoke):** `scripts/v2/smoke-run.mjs` unchanged (one-shot; select still defaults to the first Workflow); `test/dashboard-planned.test.ts`'s workflow-select expectation now lists `multi-task`; the Session page renders `SubagentTree` on every Workflow (empty state on one-shot/planned).
  - **Tests added (18):** `test/multi-task-e2e.test.ts` (5 real-daemon/real-Podman tests: the acceptance end-to-end with a one-shot child and a nested multi-task grandchild, its own reviewer each, integration, the tree, the sentinel guarantee, the orchestrator reading the integrated child result in its read-only view and the per-Agent usage rows; the read-only orchestrator with a write-enabled custom definition; a failed Subagent; a daemon SIGKILL mid-child restart; crafted Agent ids over HTTP), `test/multi-task-tiers.test.ts` (2: Tier selection/inheritance/unknown-Tier and wrong-Role Corrections over a real daemon; launch-time Tier validation leaving nothing), `test/multi-task.test.ts` (4 engine unit tests: state machine with a fake host, replay, Corrections, registry/schema), `test/multi-task-factory.test.ts` (5 in-process Factory tests with a fake ContainerRuntime: crash mid-child replay with deterministic ids/rows/one Checkpoint/no repeated turns, crafted Agent ids and the retention of nested transcripts/usage; binding precedence Slot id → Role → Workflow default definition with its own model; recursion to depth 3 with deterministic ids and parents; aborting mid-child marks the Subagent `aborted` and a restart resumes neither it nor the Session; a planned one-shot Subagent keeps its Plan on `Subagent.plan` with `Session.plan` null and its verdict from the last approved task), `test/multi-task-conflict.test.ts` (1 in-process Factory with real rootless Podman and a custom two-overlay Workflow: a Conflict inside a Subagent reported to the orchestrator, nothing of the conflicting Checkpoint applied, Session completes), `test/dashboard-multi-task.test.ts` (1 Playwright test: the tree live, nested child, nested Agent link to its transcript). Existing tests adapted, honestly and additively: `test/cli.test.ts` `WORKFLOW_NAMES` += `multi-task`; `test/agent-definitions.test.ts` `/api/workflows` lists `multi-task`; `test/usage-cost.test.ts` `SCHEMA_VERSION` 14 → 15; `test/events-hub.test.ts` `sessionOf` += `tiers: []`, `subagents: []`; `test/workflow-engine.test.ts` and `test/planned-one-shot.test.ts` fake hosts += `validateSubagentProposal`, `runSubagent`; `test/dashboard-planned.test.ts` workflow options += `multi-task`.
  - **Timings:** `npm test` on the committed tree: **414/414 in 843.4 s** at load 48 and **414/414 in 766.2 s** at load 2.5–16 (the abort-fix run; earlier on ticket 20's first commit: 412/412 in 739.9 s, 411/411 in 615.3 s; this shared host's wall time swings widely, as tickets 18–19 recorded).
  - **Gotchas:** (1) The stored `sessions.subagents` JSON carries `agents: []`; only the API view (`Factory.getSession`/`GET`) fills `agents` from the agents table — a test reading `store.getSession(id).subagents[0].agents` sees `[]` (use `factory.getSession`). (2) A nested Agent's Container name contains a dot (`pat-a-mat-<sessionId>-sa-1.worker`) — Podman accepts it; the cleanup uses the `pat-a-mat.session` label. (3) `session.desiredSlot` in engine tests: `bindControlTools` role/slot messages use the Agent id as `slot`, so nested orchestrator Corrections say `sa-2.orchestrator`. (4) The faux trace's `system` message has no text (assert prompt text on transcripts); the sentinel assertion therefore checks transcript JSON, not trace system lines. (5) A child failure test must script every Slot the child opens (all its Agents open at spawn and resolve their faux turns then). (6) The conflict test uses the in-process Factory's default `PodmanRuntime` (global setup's env image); running that file alone without `--test-global-setup` builds the image and leaves it ([`podman rmi`](https://podman.io) it). (7) `#phase` writes the Session status for the root scope and the Subagent's status for a child scope — do not call `#setStatus` for a child phase.

- **21 (read before 22, 26–29, 32, 31, R2 and anything that touches Subagents, Integration, `.gitignore` or Workflow options; the guide is `docs/v2/workflows.md` → "Parallel Subagents, exclusions and the integration worker (ticket 21)", the API is `docs/v2/api.md` → "Parallel Subagents, Integration exclusions and Workflow options (ticket 21)", the decision is `docs/adr/0009-parallel-subagents-and-deterministic-integration.md`):**
  - **Where the code is.** `src/sandbox/gitignore.ts` (`parseGitignore`, `isIgnoredByRules`, `ignoreRulesOfLayers`, `ignoreRulesOfDirectory`, `IgnoreMatcher`, `NO_IGNORE`), `src/sandbox/conflicts.ts` (`conflictEntries`, `describeConflictSide`, `renderConflictReport`, `MAX_CONFLICT_PATHS` = 5, `MAX_CONFLICT_CHARS` = 1500), `src/sandbox/format.ts` (`readStackPath`, `copyLayerPaths`, `StackPathVersion`), `src/sandbox/store.ts` (`integrate` now drops excluded changes by writing a filtered copy and takes `exclude(path, isDirectory)`, plus the public `lowersOf(ids)`), `src/workflows/multi-task.ts` (`parseSubagentProposals`, `MAX_SUBAGENTS_PER_BATCH` = 8, `ORCHESTRATOR_WRITES_OPTION`, `MULTI_TASK_OPTIONS`, `INTEGRATION_TIER` / `INTEGRATION_TIER_NAME`, `subagentOutcomesMessage`, `MultiTaskData.lastOutcomes`), `src/workflows/types.ts` (`SlotOverlay`, `SlotSpec.overlayWhen`, `WorkflowOptionSpec`, `WorkflowDefinition.options`, `WorkflowHost.options` / `runSubagents`, `SubagentOutcome.conflictReport`), `src/workflows/engine.ts` (`slotOverlayFor`, `effectiveSlot`, option/`overlayWhen` authoring checks), `src/workflows/registry.ts` (`workflowInfoOf` reports `options`), `src/sessions/manager.ts` (`resolveWorkflowOptions`, `allowedToolsFor`, `#scopeEffects.integrate` now queues a child's Integration, `#integrateOverlay`, `#integrationExclude`, `#writeConflictReport`, `#applyPendingIntegrations`, `#subagentIdOf`, `#runOneSubagent`, `#runSubagents`, `RunningSession.options` / `pendingIntegrations`, `conflictReportFile` / `readConflictReport`, `#childBindings` resolves the implicit `integration` Tier), `src/daemon/store.ts` (migration **16**, `SCHEMA_VERSION` 16, `sessions.options`, `parseOptions`), `src/schema.ts` (`WorkflowOptionInfo`, `WorkflowInfo.options`, `Session.options`, `LaunchSessionRequest.options`), `src/agents/bundled.ts` (the `integration-worker` body now says the other side arrives in the brief), `web/src/api.ts` (`Session.options`, `WorkflowInfo.options` / `WorkflowOptionInfo`, `launchSession` `options`).
  - **How parallelism works.** `propose_subagent` takes one Subagent (`{workflow, brief, tier?}`) or a batch (`{subagents: [{workflow, brief, tier?}, …]}`, ≤ 8, never both). `parseSubagentProposals` is the single parser (the state's `validate` and its `transition` both call it); per-child checks are still `host.validateSubagentProposal(child)`. The transition allocates keys `data.proposed + 1 …` in proposal order **before** any child starts; one child goes through `host.runSubagent`, a batch through `host.runSubagents(requests)` (`Promise.allSettled`, outcomes in proposal order). The children run their own `runWorkflow` concurrently in the same JS event loop — the tests prove real overlap with the faux trace (`maxInFlight(traceSpans) >= 2`) and, in the e2e, by polling for two live Subagent records and both Containers at once.
  - **Integration order is proposal order**, not finishing order: a child scope's `host.integrate(slot)` only **queues** `{subagentId: [slotIds]}` (`running.pendingIntegrations`); `#applyPendingIntegrations` walks the batch's ids in proposal order at the end of `#runSubagents`. A batch in which any child rejected (abort/close/error) applies nothing and rethrows. **The hole that created, and its fix:** a child that completed while its sibling was still running has `integration: "none"` with its Checkpoint frozen, so a close/crash before the batch's end used to lose that Integration silently; `#runOneSubagent` now **replays a completed Subagent when its integration is `none` and it has `checkpoints`** (its transcripts answer every phase, so no model is asked, and the Integration is idempotent), which is what makes the batch's Integrations survive a stop half way (tested). A replay of a *failed* or *aborted* child is still skipped. **For 22:** this is where a "drain before the next batch" or a resource cap belongs; a `runSubagents` batch of one behaves exactly like T20's `runSubagent`.
  - **Exclusions.** One predicate, `#integrationExclude(running, checkpointId, changedPaths)`: `isDerivedPath(path, running.derivedPaths)` OR the `.gitignore` matcher of `ignoreRulesOfLayers(sandbox.lowersOf([...sandbox.stack(), checkpointId].reverse()))` — **`lowersOf` takes ids TOP FIRST and `stack()` is bottom first**: forgetting `.reverse()` silently reads the bottom Layer (that bug shipped for an hour and showed "seed" for both sides of a Conflict). The store drops excluded changes by copying only the kept paths into a new Layer (`copyLayerPaths`; label `… (integrated without N excluded paths)`; a Checkpoint with nothing kept adds no Layer and logs it). `detectChanges`/`checkpoint`/`flatten` still leave Cache paths out as in T08.
  - **`.gitignore` semantics** are pinned against real `git check-ignore` in `test/gitignore.test.ts` (36 paths + a nested-repo fixture). Rules come from every `.gitignore` in the chain from the **outermost enclosing repository** down (what `git check-ignore` run at that root answers, nested repos included); a `.gitignore` above a repository does not apply inside it; a path in no repo is never ignored; `.git` paths never match; an ignored directory hides everything under it. Not supported (documented): `.git/info/exclude`, `core.excludesFile`, POSIX classes, `\` line continuation, `core.ignoreCase`. **No host `git` runs on Sandbox content anywhere in integration** — the matcher is pure and reads Layer trees; treat that as the T14 hardening answer for ticket 21 (no hardening to add, and do not add a `git check-ignore` call later without it).
  - **Conflict payload.** Written once per (subagent, checkpoint) at `#writeConflictReport` into `<home>/sessions/<id>/subagents/<subagentId>/conflict-<checkpointId>.md` (0600, Secrets redacted), read back via `readConflictReport` whenever the outcome is handed to the parent — so a replay hands the same text. Both sides are read with `readStackPath` (current stack, and `[...checkpoint.base, checkpointId]`, both reversed). Caps: 5 paths in full (sorted; the rest are named), 1500 chars per side, binaries named never printed. It rides in the orchestrator's `subagent-result` opening, indented 4 spaces.
  - **The integration worker is the implicit Tier `integration`** (`INTEGRATION_TIER = {name: "integration", bindings: {worker: {definition: "integration-worker"}}}`), resolved in `#childBindings` (a launch Tier of that name wins). An unknown Tier's message now ends with `The Tier `integration` is always available: …` — the deployed assertion in `test/multi-task-tiers.test.ts` matches the old prefix `its Tiers are "cheap", "wrongrole".` and still passes because the extra sentence comes after it.
  - **`orchestratorWrites`.** `WorkflowDefinition.options` declares boolean switches (default, description); `LaunchSessionRequest.options` is validated by `resolveWorkflowOptions` **before** `#resolveBindings` (so the resolved bindings can carry the option's tool widening) and stored in `sessions.options` (migration 16); `Session.options` is the effective set (defaults filled in). `SlotSpec.overlayWhen = {option, overlay}` switches the orchestrator Slot to `persistent`; `allowedToolsFor` then gives that Agent **every** generic tool (its definition was written for a read-only Slot). The multi-task `accept_result` transition checkpoints `orchestrator` (key `orchestrator:<data.rounds>`) and integrates it **before** `deleteNotes("reviewer")` and before Final approval; the Workflow's reviewer's view is the Sandbox stack, so the orchestrator's own files are not in it while it reviews (asserted in the e2e). A Conflict there throws at the root → the Session fails naming the paths.
  - **For 22 (tree limits, token budget):** the seams are `#runSubagents` (count non-terminal `running.subagents` for concurrent Agents, `parent.depth + 1` for depth, `running.subagents.length` for total spawned) and `#validateSubagentProposal` (a `Correction:` per child) or a new check in the multi-task `validate` (it already parses the batch, so a batch-level refusal is one line there). `MAX_SUBAGENTS_PER_BATCH` (8) is a per-call bound only; nothing limits concurrent children yet. For the token budget, `PauseReason "token_budget"` and `BLOCKING_PAUSE_REASONS` are ready (T15) and `Factory.recordUsage`/`#recordAssistantUsage` are the hook; a paused Session parks every child at the gate (tested for a parallel batch).
  - **For 32 (planner):** a multi-task Session's orchestrator sees the batch outcomes in one opening; a planner Workflow can itself be a Subagent or the Session; `WorkflowOptions` are available to any Workflow's transitions via `host.options`.
  - **For 26–29 (compaction):** nothing here touches conversations; a compacted Agent keeps its transcript, so `inspectPhase` and the replay contract are unchanged.
  - **For 31 / 16 / R2:** `GET /api/workflows` now carries `options` (the //api/workflows deep-equal in `test/agent-definitions.test.ts` was adapted); the CLI has no `--options`/`--tier` flags and the Dashboard launch form no option control (listed under "Deliberately not here yet" in api.md). `Session.subagents` remains the tree; siblings are nodes with the same `parent`.
  - **Tests added (26):** `test/gitignore.test.ts` (7: the git-check-ignore comparison, nested repos, rules above a repo, parseGitignore syntax, the ignored-dir rule, Layer-stack resolution, `copyLayerPaths`), `test/parallel-subagents.test.ts` (13: batch parsing, a batch through a fake host, Corrections, `orchestratorWrites` on the state machine, the Conflict report renderer, the integration Tier, two children at once in an in-process Factory with `maxInFlight >= 2` and per-child Overlays, close/resume mid-batch, a child completed before its sibling and its Integration recovered on resume, abort mid-batch, pause/resume mid-batch, Workflow options at launch, `orchestratorWrites` across a restart — the stored option, the reopened Overlay over its pre-close upper, one freeze and one Integration), `test/parallel-subagents-e2e.test.ts` (4, real daemon + rootless Podman: disjoint parallel children + gitignored `target/` output dropped, same-file Conflict with the conflicting child finishing first + integration worker resolves, `orchestratorWrites`, and its root-scope Integration Conflict failing the Session with nothing of its Overlay applied), `test/dashboard-parallel.test.ts` (1 Playwright: two siblings live in the tree), plus two in `test/sandbox-store.test.ts` (one adapted, one new: excluded paths dropped at Integration, dropped deletion never removes a file, a filtered Layer verifies, an all-excluded Checkpoint adds no Layer). Existing tests adapted, honestly and additively: `test/usage-cost.test.ts` `SCHEMA_VERSION` 15 → 16; `test/agent-definitions.test.ts` `/api/workflows` += `options` and the multi-task title; `test/events-hub.test.ts` `sessionOf` += `options: {}`; the fake hosts of `test/multi-task.test.ts`, `test/planned-one-shot.test.ts`, `test/workflow-engine.test.ts` += `options`, `runSubagents`; `test/multi-task.test.ts`'s `outcome()` helper += `conflictReport: null`. No assertion was weakened.
  - **Timings:** 440 tests (414 existing + 26 new). Full `npm test` (`--test-concurrency=2`, `TMPDIR=/dev/shm/tmp` because the root filesystem had under 10 GiB free — see ticket 17's warning): **440/440 twice in a row on the committed tree — 202.7 s and 202.4 s** at load 1.4–3.3 (203.1 s and 208.6 s on the same tests one commit earlier; 438/438 in 190.5 s, 192.5 s, 199.1 s and 199.9 s before the last two tests were added; the advisor measured 627 s wall on its own ext4 `/tmp`). The new test files' own wall time: `gitignore` 0.2 s, `parallel-subagents` ~8 s, `parallel-subagents-e2e` ~15 s (three Sessions, five Containers' worth of work), `dashboard-parallel` ~4 s — the parallel Podman work adds roughly 15–20 s to the suite. `cd v1 && npm test` 229; `node scripts/v2/smoke-run.mjs` passes unchanged; glossary, `--noUnusedLocals` (both projects) and the export scan clean.
  - **Gotchas:** (0) two for the tests added after the review: an in-process Factory test with `orchestratorWrites` can exercise the orchestrator's write by putting the file straight into `overlays/orchestrator/upper` on the host (the fake ContainerRuntime starts no Container, so that is where its tools' writes would land); and a *failed* Session does not flatten the Sandbox (its stack is the base plus whatever integrated), so assert on `store.json`'s `stack` and the Layer trees rather than on a flattened Layer. (1) `host.integrate` for a child scope inside a batch is *deferred*: it returns before anything is applied, so a Workflow must not expect the stack to have changed on the next line (only the built-in one-shots call it, at their last transition). (2) `Subagent.integration` for a child of a batch is written at the end of the batch, not at the child's acceptance. (3) In tests, `t.after` hooks run in **registration order**: remove a temp dir in the same hook that closes the Factory (or after it), or `rmSync` hits `EBUSY` on a mounted Sandbox view. (4) An in-process Factory test that closes while a faux stream is in flight can trip `appendTrace` (`ENOENT`) if the trace file's directory is removed first — wait for the Sessions to finish, or keep the trace file inside the home you remove last. (5) `read_file` outputs are line-numbered (`     1\tA`); assert on that, not on the raw file text. (6) A Conflict report's lines are indented 4 spaces inside the orchestrator's opening, so regexes must allow `\s*` around the code fences. (7) The e2e for a gitignored `target/` needs a real repository in the Sandbox: a `host-path` source of a fixture `git init`-ed directory (plus `PUT /api/settings {importRoots}`); `host-path` copies `.git` too. (8) The orchestrator's bundled definition has read-only `allowedTools`, so `orchestratorWrites` only works because the Factory widens the tools of a read-only Slot an option turns into a writer — do not "simplify" that away.

- **R2 (read before 23 onwards and anything that edits a Workflow, `docs/v2/workflows.md` or `scripts/v2/smoke-run.mjs`):**
  - **The authoring API is one module now.** `src/workflows/index.ts` exports everything a Workflow imports: the definition and state types, `WorkflowHost`, `ControlToolSpec`, `Handoff`, the engine (`runWorkflow`, `WorkflowEngineHost`, `validateWorkflowDefinition`, `effectiveSlot`, `slotOverlayFor`, `validateSubagentProposals`, `nudgeMessage`, `MAX_NUDGES`) and the argument helpers (`stringParam`, `stringListParam` in the new `src/workflows/params.ts`). The three built-ins import from `./index.ts`. The index does **not** export the registry or the built-ins (no cycle): `BUILTIN_WORKFLOWS`, `WorkflowRegistry`, `workflowInfoOf` stay in `registry.ts`, the Plan model in `plan.ts`. A Workflow module under `src/workflows/` imports from `./index.ts`; `stringParam` is no longer in `one-shot.ts` (`stringListParam` is new).
  - **What changed in the API (behaviour-preserving):** `WorkflowHost.savePlan` returns `Promise<void>` and is awaited like every other effect (`log` is the one synchronous call); `SlotOverlayWhen`, `FinalApprovalContext<D>`, `TerminalLogContext<D>` and `OpeningPurpose` (`TranscriptPurpose` minus `nudge` and `human`) are named types replacing inline shapes; the engine host callback `reviewRejectionLimit` is now `blockForReviewRejectionLimit` (it blocks the Session for the Operator); `validateSubagentProposals(host, children)` loops `{ index, batchSize }` for one `propose_subagent` call's children and the multi-task `validate` uses it. **A fake `WorkflowEngineHost` in a test needs the new callback name and an `async` `savePlan`.**
  - **Two authoring rules are now checked at start-up** by `validateWorkflowDefinition`: a `legal` tool listed twice in one state, and a legal tool shared by two states of the same Slot (recovery counts a state's handoffs by tool in the Slot's whole transcript). Reuse across two *different* Slots is fine. **For 32/33 and any new Workflow:** give each state of a Slot its own legal tool names.
  - **The guide and its compiled example.** `docs/v2/workflows.md` gained an authoring-API table and an "Author checklist"; every snippet imports from `./index.ts`. Its "A compact custom Workflow" block is mirrored in `test/workflow-author-api.test.ts`, which runs it on the engine, compares the mirror with the guide's block, checks that every export of `index.ts` is named in the guide, and that every `host.<name>` the guide writes is a `WorkflowHost` member (and every member is in the Effects table). **Add an export to `index.ts` → name it in the guide; the test will fail otherwise.**
  - **The smoke run covers M2.** `node scripts/v2/smoke-run.mjs` (~31 s) runs three Sessions in one daemon: the R1 one-shot, a **planned one-shot** (Plan tasks `in progress` → `done`, an approved amendment to version 2, Final approval) and a **multi-task** from a temp git repository whose Import root is saved through the Settings page (two parallel Subagents conflicting on `shared.txt`, the Conflict report on disk, the integration worker's `Tier integration` node, the flattened `shared.txt` is `one\ntwo\n`). It rewrites the same script file before each launch (the faux Provider reads the script at every launch), and cleans up in `finally` even on a failure (exit 1). `docs/v2/smoke-test.md` steps 13–14 are the by-hand version with both scripts and what success looks like.
  - **Test count and timings:** 475 tests (467 + 8 in `test/workflow-author-api.test.ts`); no existing assertion changed — the fakes' `savePlan` became `async` and their `reviewRejectionLimit` key became `blockForReviewRejectionLimit`. Baseline before the review: 467/467 in 211.4 s at load 2.1–2.8 (`TMPDIR=/dev/shm/tmp`); after the change 475/475 in 207.3 s at load 1.1–2.9; all seven later full runs were green (204.8–211.6 s); the final two on the submitted tree are in the R2 acceptance demo. `cd v1 && npm test` 229; glossary, `--noUnusedLocals` (both projects) and the export scan clean.
  - **Gotchas:** (1) `test/slot-bindings-e2e.test.ts`'s unusable-model fixture is `nowhere/m1` now (`400 provider_not_configured`, message `no Provider "nowhere" is configured`) — no catalog Provider name in that test. (2) The smoke run needs `git` on `PATH` (it makes a temp repository under its temp dir; `--keep` keeps it with the screenshots). (3) Unused exports removed in R2: `SubagentProposalParse`, `amendmentOf`, `reviewerAmendmentMessage`, `reviewerPlanMessage`, `INTEGRATION_TIER_NAME`, `skillProposalOf` — the message builders named in `workflows.md` and `INTEGRATION_TIER` stay exported. (4) The engine's own host (`WorkflowEngineHost`) is not the author's `WorkflowHost`: `blockForReviewRejectionLimit`, `runPhase`, `setStatus`, `awaitFinalApproval`, `subagentId`, `data()` live on the former.

- **23 (read before 24–29, R3 and anything that adds a tool, a Control tool or a scripted faux turn in a test; the API is `docs/v2/api.md` → "Parallel tool calls (ticket 23)"):**
  - **What the mechanism is.** pi-agent-core **1.10.0** already runs the calls of one assistant message in parallel: `Agent` takes `toolExecution: "parallel" | "sequential"` (default parallel; `"sequential"` when the config says so or any tool has `executionMode === "sequential"`). In `dist/agent-loop.js` (`executeToolCallsParallel`) it prepares every call of the message in call order (`tool_execution_start`, `prepareToolCall`), then invokes all prepared executions without awaiting any (`Promise.all`), and only after **all** have settled emits the tool-result messages **in call order**; each execution catches its own throw into an error result (`executePreparedToolCall`). Ticket 23 turned it on: `PiAgentRuntime` now defaults `OpenConversationOptions.toolExecution` to `"parallel"` (`src/runtime/pi-agent-runtime.ts`, `"sequential"` kept on the seam for tests). No other loop code changed. The Factory calls nothing extra in `#openAgent`.
  - **Where the code is.** `src/runtime/pi-agent-runtime.ts` (`toolExecution` default + comment), `src/runtime/types.ts` (option doc), `src/container/managed.ts` (`#starting`: `#start()` single-flights `#doStart()` — concurrent `exec`s share one start, a failed start clears it, the next call retries; `PodmanContainer.ensureStarted` was already single-flight), `src/tools/generic.ts` (`bash` reads `cwd` once when the call starts (`requested`), sets it, passes `cwd: requested` to the exec; `hasRipgrep` single-flights its `rg --version` probe through `ripgrepCheck`), `src/sessions/control-tools.ts` (the alone-in-turn check was already there: `invalidReason` → `options.toolCallsInCurrentTurn() > 1`; unchanged).
  - **Behaviour (pinned in api.md and the tests).** All calls of a turn start before any is awaited; results are recorded/delivered when the whole turn has settled, in call order, paired by `toolCallId`; a throwing/unknown/failing tool is an error result beside the others and stops nothing; the next model request happens in the same Agent run with all results (so a `Correction:` is seen at once, no nudge needed unless the next assistant turn makes no tool call); usage (one row per model response), transcript schema, events and recovery (`openToolCalls` answers every unanswered call with the interrupted result, in call order) are unchanged; there is **no concurrency cap** (a turn runs as many calls at once as the model made).
  - **Control tool rule.** A Control tool must be the only tool call of its turn. If the assistant message holds a Control tool and anything else (a generic tool, an unknown tool, another Control tool, or the same Control tool twice), the Control tool is **not executed** — no handoff/state/Checkpoint/Notes/Plan/Subagent/skill effect — and gets the existing `Correction: a control tool must be the only tool call in its turn, and this turn calls <N> tools. Nothing changed, … Call one of them as the only tool call in its turn.` The **non-Control calls of that turn still run** and their results are delivered beside the `Correction:`. Two Control tools in one turn: every one is refused that way. The refused call stays in the transcript (its result is the error); `inspectPhase`/handoff counting ignores error results, so recovery is unchanged. **For 25 (`wait`):** binding `wait` through `bindControlTools` gives it this rule for free (its state lists it in `legal`); do not hand-roll a Control tool outside the binder without the same `toolCallsInCurrentTurn() > 1` check.
  - **`bash` remembered cwd under concurrency.** One remembered directory per Agent (`/sandbox` initially). Each `bash` call reads it once when the call starts; a `cwd` parameter moves that call (and the remembered directory from then on); calls of a turn start in **call order** (pi invokes the prepared executions synchronously in order, so each tool's synchronous prefix runs in call order), so a later call of the same turn sees an earlier call's `cwd`, and the **last call in call order that names `cwd`** is what later turns remember. A refused `cwd` (path escapes) throws before anything changes. The other generic tools always resolve relative paths against `/sandbox`.
  - **Tests added (7; suite is 482: 475 + 7).** `test/parallel-tools-e2e.test.ts` (1, real daemon + rootless Podman, ~17 s alone: worker warms the Container, then three 2 s `bash` calls in one turn each `touch /scratch/started-<n>` and wait for all three before sleeping → all three report `saw all`, in-container span 2.1 s, daemon-side turn wall 2.4 s, all three intervals overlap; results in call order paired by ids `par-1..3`; a mixed turn (`write_file`×3, `read_file` of `/scratch/par-1.log`, a failing `read_file missing.txt`, `bash sleep 1`) reports all six; the cwd rule (`docs`, inherited `docs`, `other`, then next turn `other`); worker `submit_result`+`bash` → Correction + bash ran; reviewer two Control tools → two Corrections; reviewer `read_file`+`accept_result` → read ran + Correction; lone `accept_result` accepted; Final approval completes; trace request counts 7 worker / 3 reviewer), `test/parallel-tools.test.ts` (5, no Podman: `ManagedContainer` three concurrent execs → one create/one start/max in-flight 3/one `onChange`, then no second start; failed start rejects both callers with one start attempt and the next exec retries and succeeds; runtime default parallel with a barrier tool (3 holds at once, results in call order even when finishing in reverse, an unknown tool is an error result) and a throwing tool beside a hold; `toolExecution: "sequential"` still runs one at a time), `test/workflow-engine.test.ts` (+1: the binder refuses two different Control tools in one turn and the same one twice with the `Correction:`, `handoff` stays null, a lone one is accepted).
  - **Existing fixtures adapted, additively (no assertion weakened):** `test/session-e2e.test.ts` — the worker's `edit_file notes.txt` + `read_file notes.txt` turn was split (the read-back is its own turn) and its `notesAttempt` is now found with `.find(isErrorResult)`; the reviewer's round-1 turn writes + bashes with `read_file notes.txt` moved to a following turn. `test/secrets-e2e.test.ts` — `read_file leak.txt`, `list_dir d`, `grep` moved to a new turn after the bash calls that write them. `test/container-lifecycle.test.ts` — the reviewer human-turn at awaiting_final_approval split into `write_file probe.txt`, then the `bash … ls -1 /sandbox` turn, then the text turn (that human turn is now three model requests, not one; no count assertion in that test). **Rule for new tests/scripts/demos: never make one call of a turn depend on another call of the same turn (a read-back or `ls`/`grep` of what the turn writes belongs in the next turn).**
  - **For 24 (Background Jobs):** starting several Jobs in one turn needs nothing new from the loop (each `bash` tool call runs concurrently and returns when the job tool returns); a Job's completion is injected as a Factory message at the next turn boundary, never between the calls of a turn (results are delivered together after the turn settles). `Factory.#hasLiveJobs(agent)` is still the idle hook (`src/sessions/idle.ts`). If a Job tool needs to run while other calls of the turn run, it simply does.
  - **For 26–29 (compaction):** the compacted history is unchanged in shape — one assistant message with N tool calls followed by N tool results in call order; keep calls and results paired by `toolCallId` and in that order. A parallel turn records all its results at once (a crash before that leaves all of them to `openToolCalls`).
  - **For R3:** review the four choices in the decision entry below: pi's own `toolExecution` switch rather than a Factory-side executor, unbounded concurrency, results delivered only when the whole turn has settled and always in call order, the cwd rule (call order, last `cwd` in call order wins), and "non-Control calls of a mixed turn still run".
  - **Gotchas:** (1) A turn that gets a `Correction:` and then has its next assistant turn call the legal Control tool consumes the next scripted turn **in the same `send`** — it does not produce a `nudge` user message (user purposes for that Agent stay `["task"]` / `["review"]`); assert on that, not `["task","nudge"]`. (2) `conversation.toolCallsInCurrentTurn()` is the count of the **last** assistant message (0 after a text-only turn), set at its `message_end` before the tools run. (3) pi emits `tool_execution_start`/`tool_execution_end` events in completion order; our runtime ignores them (only `message_end` is recorded), which is why the transcript stays call-ordered. (4) In `test/parallel-tools.test.ts` the fake `Container` deliberately does **not** single-flight its own `ensureStarted`, so the test proves `ManagedContainer`'s `#starting` does; its `ensureStarted` returns at once only once `started` is true (like `PodmanContainer`), otherwise `startAttempts` counts every call. (5) The e2e uses `date +%s%3N` (milliseconds: epoch nanoseconds overflow a JS number). (6) `container-lifecycle`'s human-turn tests and `secrets-e2e` are the only other files with multi-call turns; the rest of the suite has single-call turns only.
  - **Environment/timings:** host Pop!_OS, Node 26.15.1, rootless Podman 4.9.3, load 1.1–1.8, `/` 60 GiB free; all runs used `TMPDIR=/dev/shm/tmp` (which holds older `compaction-snap-*`/`file-tools-*` directories from earlier sessions — not this ticket's). `test/parallel-tools-e2e.test.ts` alone with `--test-global-setup`: 17 s, in-container span 2102 ms, daemon turn wall 2444 ms (the e2e prints these via `t.diagnostic`), mixed turn 1534 ms. First full `npm test` after the change: 482 tests, 481 pass / 1 fail (the session-e2e read-after-write race above), 208 s; the two green full runs on the submitted tree are in the acceptance demo below.

- **24 (read before 25, 26–29, R3, 14, 12 and anything that touches Containers, the transcript schema or the Dashboard's agent page; the API is `docs/v2/api.md` → "Background Jobs (ticket 24)"):**
  - **Where the code is.** `src/jobs/jobs.ts` (the Job's files and the runner script, `readJobLog`/`formatJobOutput` with the caps, `jobCompletionMessage`, `jobStatusText`, `commandExcerpt`), `src/jobs/watcher.ts` (`JobWatcher`: one `setInterval`, 200 ms, exit file + a 5 s liveness check), `src/tools/jobs.ts` (`makeJobTools`: `job_status`, `job_output`, `job_kill`, plus the shared `withRedaction` wrapper moved here from `generic.ts`), `src/tools/generic.ts` (`bash` gains `background` when `makeGenericTools` is given a `background` callback; `failureText` is exported), `src/sessions/manager.ts` (`#startJob`, `#killJob`, `#finishJob`, `#jobEnded`, `#jobLost`, `#interruptAgentJobs`, `#interruptSessionJobs`, `#jobToolAgent`, `#pendingJobNotice`, `#jobNoticeText`, `#startedJobText`, `#hasLiveJobs`, `#armIdle`/`#rearmIdle`, `#checkOutcome`, `Factory.jobs`/`job`, `#publishJob`, the `recover()` Job block), `src/container/{types,podman,managed}.ts` (`execDetached`, `adoptExisting`, `adopt()`, `containerExists`, `removeSessionContainers(id, keep)`), `src/secrets/exec-env.ts` (the wrapper forwards both), `src/sandbox/{store,orphans,fuse}.ts` (`checkpointForKey`, `close({keepViews})`, the orphan sweep's `keepPaths`, `openOverlay` reusing a mounted view), `src/daemon/store.ts` (migration 18, `SCHEMA_VERSION` 18, `nextJobId`/`createJob`/`deleteJob`/`getJob`/`listJobs`/`listRunningJobs`/`finishJob`/`markJobNoticeDelivered`/`pendingJobNotices`), `src/daemon/events.ts` (`job.updated` + `#matches`), `src/daemon/server.ts` (`GET /api/sessions/{id}/agents/{slot}/jobs`), `src/runtime/*` (`jobId` on `SendOptions`/`RecordedMessage`), `src/transcripts/transcript.ts` (entry `jobId`), `src/schema.ts` (`JobStatus`, `Job`, `JobListResponse`, `JobUpdatedEvent`, `TranscriptPurpose += job-completed`, `TranscriptEntry.jobId`, `FactoryEvent` += `job.updated`), `web/src/views/TranscriptView.tsx` (the Jobs panel), `web/src/api.ts` (`Job`, `fetchJobs`, `JobUpdatedEvent`), `web/src/styles.css`, `src/agents/bundled.ts` (the worker prompt names the Job tools).
  - **The model in one paragraph.** A Job is one detached `bash` command of one Agent: `podman exec -d bash -c <runner> pat-a-mat <log> <exit> <pid> <cwd> <cmd>` starts a runner that `set -m`s the command into its own process group, writes the pid, redirects stdout/stderr to `/scratch/jobs/<id>.log` and writes the exit status to `/scratch/jobs/<id>.exit` when the command ends. All three files are in the Agent's scratch **host bind mount**, so the daemon reads them directly (a `stat` per tick: no exec, no output to drain) and the log survives a stopped Container. Statuses: `running`, `exited` (0), `failed` (≠0), `killed` (`job_kill`), `interrupted` (the Container went away first, no exit code). `job_kill` = `kill -TERM -- -<pid>` on the group, 2 s for the exit file, then `kill -KILL -- -<pid>`, 2 s more, then a `kill -0` liveness check. A killed Job sends **no** completion message; every other ending does.
  - **The completion message is the implicit subscription.** A finished Job with `notice_at IS NULL` (`pendingJobNotices(sessionId, slot)`, oldest first) is sent as `conversation.send(text, {purpose: "job-completed", jobId})` at the Agent's next turn boundary: in `#phase`'s loop after a `send`/`continue` returned without a handoff (before any human message and before the nudge — it is not a nudge and `inspectPhase` ignores it), and in `#runHumanTurn` before the Operator's message. The transcript entry carries `jobId`; the Agent's `onMessage` marks `notice_at` from that entry, so a crash between the append and the mark delivers it exactly once (`#pendingJobNotice` finds the entry and marks it instead of sending it again). The text: `Background job job-1 finished: status failed, exit code 7.\nCommand: … , ran for 1.5 s\nIts output is in /scratch/jobs/job-1.log: read it with job_output {"job_id": "job-1"} …`; an interrupted Job's says so and that there is no exit code. No output excerpt in the message (documented choice). Redacted with `#secrets.redactAll` before it is sent.
  - **Delivery points — read this before extending.** (1) `#phase`: between turns, after a human message came back empty; (2) `#runHumanTurn`: before the Operator's message. **Not** at a phase's opening message (the opening goes out first; a pending notice is delivered after that phase's first turn ends without a handoff — so an Agent that answers its opening with a control tool never gets the notice), **not** at `#awaitFinalApproval` and **not** while paused. **For 25 (`wait` and the event bus):** the seam is the finished Job row with `notice_at IS NULL` plus the `job.updated` event; wake an idle/parked Agent by calling `running.wake?.()` (the `#awaitFinalApproval` pattern) or by letting the phase's `gate.pass` return, and deliver `#pendingJobNotice` at the boundary you create. A sleeping Agent with live Jobs keeps its Container (the idle rule); with no Jobs it stops after the grace.
  - **The idle rule.** `#hasLiveJobs(sessionId, slot)` = any Job row of that Agent with `status = 'running'`; asked in the idle monitor's `isIdle`, again in `#stopIdleContainer`, and on the recovery path. When a Job ends while its Agent is idle, `#afterJobEnded` → `#rearmIdle` starts a fresh grace (`markIdle`), so the Container is stopped when the grace runs out instead of never.
  - **What kills a Job of a live Session.** Anything that removes the Agent's Container: a Checkpoint freeze (`#scopeEffects.checkpoint`), a scratch/Review view replacing it (`#openScratchOverlay`), the end of the Session, an idle stop (never while a Job is live). `ManagedContainer`'s `onChange` hook now tells the Factory when `hasContainer` went false → `#interruptAgentJobs(sessionId, slot)` marks the Agent's running Jobs `interrupted` at once (no waiting for the 5 s liveness check), and the Agent gets the interrupted notice at its next boundary. **A worker that submits while a Job runs therefore loses the Job** — `submit_result` freezes a Checkpoint, which removes its Container. The bundled worker prompt says so.
  - **Across a restart.** Graceful `Factory.close()` keeps the Container of an Agent with a live Job (`#disposeContainers(…, {keepForJobs})`), keeps its bind-mount paths mounted (`sandbox.close({keepViews})`), and marks nothing. `Factory.recover()` then, for every Job still `running`: (a) exit file there → finish it (`#jobEnded`); (b) Container there and `slot_overlay = 'persistent'` → **keep** the Container (`removeSessionContainers(id, keep)`), keep its `mount_paths` out of the orphan sweep (`cleanupOrphanViews(home, keep, log, keepPaths)`; `mountView` is skipped for a view that is already mounted), and `#jobs.track` it again; the resumed Agent's `ManagedContainer` gets `adoptExisting: true` and `#openAgent` calls `container.adopt()` so `AgentSummary.container` is `running` from the start and `ensureStarted` never runs `podman run --replace`; (c) anything else → `interrupted` + pending notice. A **SIGKILL** crash is case (b): the Containers are still there. A Job in a scratch or read-only Slot's Container cannot be kept (it is `interrupted`); a Session that fails to resume has its Containers removed (`#failResume`). **`#scopeEffects.checkpoint` only removes the Container when the key is new** (`sandbox.checkpointForKey`) — a replayed key froze nothing and must not kill a Job or a kept Container.
  - **For 25:** `job.updated` already fires on start, end, notification delivery and interruption; `JobWatcher` is one timer per Factory with `track`/`untrack`/`untrackSession`/`close`; a `wait` Control tool bound through `bindControlTools` gets the alone-in-turn rule for free (ticket 23). A `wait` that ends the turn must expect the completion message to be delivered at the boundary *after* the wait returns.
  - **For 26–29 (compaction):** the completion message is an ordinary `user` message with `purpose: "job-completed"` and `jobId`; compaction may summarise it like any other Factory message, but keep `jobId` entries' exactly-once rule intact (`#pendingJobNotice` only looks at `agent.entries`, which is the whole transcript, not the model's context).
  - **For 14 (disk):** Job logs live in the Agent's scratch (`sessions/<id>/agents/<slot>/scratch/jobs/*.log`) and are **not** capped at capture; they are counted by the scratch/disk accounting like any other scratch file and go with `archiveSession` (`#removeSessionDir` removes `agents/<slot>/scratch`). Jobs survive archiving in SQLite (nothing prunes `jobs` rows). Uploads/exports retention is unchanged.
  - **For 09 (Secrets):** a Job's detached exec carries the Session's granted Secrets exactly like any other exec (`containerWithSecretEnv`'s `execDetached`; `--env NAME` from the daemon's own child environment). `job_output` redacts before the text is cut into lines and the tool wrapper redacts again; the completion message is redacted once with `redactAll`. A Secret's **value written into the log file** stays in the log file (the Agent's own scratch, as with any file it writes) — `job_output` returns the marker.
  - **For 11 / R3 (Dashboard):** the transcript (agent) page has a Jobs panel: `jobs` (`data-count`), `jobs-empty`, `job` (`data-job-id`, `data-status`), `job-id`, `job-status`, `job-exit` (`data-exit-code`), `job-command`, `job-started`, `job-finished`, `job-log`. It loads `GET /api/sessions/{id}/agents/{slot}/jobs` on open and after a resync, and applies `job.updated` live. `job.updated` reaches `overview`, the Session's `session` view and the owning Agent's `transcript` view only (not `inbox`).
  - **For 16 (CLI):** no CLI surface yet — `GET /api/sessions/{id}/agents/{slot}/jobs` is the only Job endpoint; `--json` on a Session does not include Jobs (they are per Agent). Codes: `not_found` for an unknown Agent/Session on the jobs route.
  - **For 20/21 (Subagents):** a Subagent's Agent has its own ids and its own scratch (`agents/sa-1.worker/scratch/jobs/…`) and its Container name `pat-a-mat-<sid>-sa-1.worker`; `job_status`/`job_output`/`job_kill` only see that Agent's Jobs. A Job in a Subagent's Container is `interrupted` on recovery when the Slot is scratch/read-only. Nothing in the Subagent tests was changed; a Subagent Job is **not** separately tested (the store unit test covers per-Agent ids incl. `sa-1.worker`).
  - **For 12:** `ManagedContainer.onChange` now also means "a removal killed this Agent's Jobs"; `adopt()` is the new "the Container is already there" path (never starts one); `PodmanContainer.adoptExisting()` sets `#started` without `podman run`.
  - **Tests added (17; suite is 499: 482 + 17).** `test/jobs-unit.test.ts` (7), `test/jobs-e2e.test.ts` (8, real daemon + rootless Podman, ~50 s for the file with the shared global setup), `test/dashboard-jobs.test.ts` (2, Chromium: the Jobs panel live over the WebSocket + a reload, and the Jobs endpoint's shapes/404). Additive fixture edits only: `test/usage-cost.test.ts` (`SCHEMA_VERSION` 17 → 18) and `test/workflows-generic.test.ts` (`jobUpdated: () => {}` in the fake sink). No assertion weakened.
  - **Gotchas:** (1) In `#startJob` the runner's three paths are **Container** paths (`/scratch/jobs/<id>.{log,exit,pid}`), never the host paths — a host path inside the Container is silently nowhere (the first version marked every Job `interrupted`). (2) The bash tool returns **before** the Container has started for a Job: `waitForJob(... "running")` sees the row before `AgentSummary.container` is `running` (the row is written before the detached exec); poll for the container state instead of asserting it right away. (3) The Job tools are **not** in `AGENT_GENERIC_TOOLS` on purpose (it would change every definition on disk and `test/parallel-subagents.test.ts`'s pinned list); they are bound to every Agent beside the generic tools, and `bash` decides `background` by the presence of the `background` callback. (4) `factory.output()` (the daemon's captured stdout+stderr) can lose a line when a `console.log` and a `console.error` interleave — use `console.log` for debugging a spawned daemon. (5) `containersWithLabel` takes the **label** (`pat-a-mat.session=<id>`), not `(daemon, sessionId)`. (6) The settings body is `{ idleGraceSeconds: 0.5 }`, not `{ container: { … } }`. (7) A Job's `job-1` id is per Agent: `nextJobId` scans the Agent's rows, so ids are never reused even after a restart. (8) `readJobLog` tail drops the first (partial) line when it did not read from byte 0. (9) A test that leaves a daemon alive hangs the file (node:test has no per-test timeout here) — a failing assertion before `t.after` runs leaves the daemon; kill it by PID (`pkill -f "pat-a-mat[.]ts serve .*<your-temp-dir-pattern>"`).
  - **Environment/timings:** host Pop!_OS, Node 26.15.1, rootless Podman 4.9.3, `/` 60 GiB free, load 1.4–1.9, all runs `TMPDIR=/dev/shm/tmp`. Full `npm test`: 499 tests, **235.2 s** (ticket 23's 482 took 208.7 s at load 1.3–1.7 — so roughly **+28 s** at `--test-concurrency=2`, of which ~15 s is `test/jobs-e2e.test.ts`'s own sleeps). `test/jobs-e2e.test.ts` alone with `--test-global-setup`: ~50 s (7 tests) + the 8th; `test/dashboard-jobs.test.ts`: ~16 s; `test/jobs-unit.test.ts`: ~0.6 s.


- **25 (read before 26–29, R3, 31, 14, 16, 11 and anything that touches the transcript schema, the phase loop or the idle rule; the API is `docs/v2/api.md` → "`wait` and the event bus (ticket 25)", the authoring guide `docs/v2/workflows.md` → "`wait`: waiting inside a phase (ticket 25)", the decision `docs/adr/0010-waits-wake-on-a-factory-event-bus.md`):**
  - **Where the code is.** `src/sessions/bus.ts` (`EventBus`: `publish`/`subscribe`, `scheduleTimer`/`cancelTimer`/`armedTimers`/`close`, the unref'd re-arming timer, `WAIT_EVENT_KINDS`, `newWaitId`, `newWakeId`), `src/sessions/wait.ts` (`WAIT_TOOL_NAME`, `MAX_WAIT_TIMEOUT_MS` = 7 days, `parseWaitArgs`, `planWait`, `waitDescription`, `waitAcceptedText`, `timerWakeText`, `childFinishedWakeText`, `waitControlTool()`), `src/sessions/control-tools.ts` (`ControlState.wait`, `ControlToolSpec.sleep`/`alwaysLegal`, `BindControlToolsOptions.prepareSleep`, `SleepPreparation`), `src/sessions/environment-prompt.ts` (`waitingSection()` in `systemPromptFor`), `src/sessions/manager.ts` (`#onWaitEvent`, `#wakeWaiter`, `#recordWake`, `#wakeSleeper`, `#releaseSleepers`, `#pendingWaitWake`, `#boundaryStep`, `#putToWait`, `#waitOfPhase`, `#childFinished`, `#startSubagents`, `#subagentOutcomes`, `sleeperKey`, `isBusyStatus`, `PhaseStep` kind `wait`/`resume-wait`, `RunScope.lastAgent`, `RunningSession.background`/`stopping`, `PhaseSpec.refreshView`, `Factory.#bus`/`#sleepers`, `Factory.providers.ensureBuiltinProviders()` is what makes a limiter exist in an in-process test), `src/daemon/store.ts` (migration **19**, `SCHEMA_VERSION` **19**: `agent_waits`, `wait_wakes` + `wait_wakes_agent`/`wait_wakes_record`; `saveAgentWait`/`getAgentWait`/`listAgentWaits`/`deleteAgentWait`, `createWaitWake` (INSERT OR IGNORE, one per Agent+kind+ref)/`getWaitWake`/`pendingWaitWakes`/`listWaitWakes`/`markWaitWakeDelivered`, `clearSessionWaits`), `src/schema.ts` (`AgentStatus += waiting`, `TranscriptPurpose += wait-wake, subagent-spawned`, `TranscriptEntry.waitWakeId`), `src/runtime/{types,pi-agent-runtime}.ts` + `src/transcripts/transcript.ts` (the `waitWakeId` carrier), `src/workflows/types.ts` (`WorkflowHost.startSubagents`, `WorkflowHost.subagentOutcomes`), `src/workflows/multi-task.ts` (`wait` on `propose_subagent`, `SubagentProposalParse.wait`, `MultiTaskData.spawned`, the `subagent-spawned` opening + `subagentSpawnedMessage`, `data.outcomes = host.subagentOutcomes()` on `submit_result`), `src/agents/bundled.ts` (worker and orchestrator prompts mention `wait`), `web/src/{api,format,styles.css}.ts(x)` (`waiting`, `.status-waiting`, `activeAgentsLabel`/`primaryAgentSlot` include a waiting Agent).
  - **How a wait works, in one paragraph.** `wait` is bound through `bindControlTools` like a Workflow's control tool, but with `sleep: true` + `alwaysLegal: true`, so it is legal in every state for every Role and `invalidReason` skips the Role/state checks (the alone-in-turn rule still applies through `toolCallsInCurrentTurn()`). `prepareSleep` (the Factory's own, in `#openAgent`) parses the arguments, sets `control.wait = planWait(request)` and returns the tool result text; the tool result is recorded at once and the turn ends (`terminate`). `#phase`'s loop sees `state.wait !== null` after `send` returned, checks `#boundaryStep` first (something already owed is delivered and the wait is dropped), else `#putToWait`: save the `agent_waits` row, arm the bus timer for the absolute deadline, status `waiting`, `#setAgentIdle(true)`, await a resolver in `Factory.#sleepers`. The bus event → `#wakeWaiter` cancels the timer, deletes the wait row, records the wake (`wait_wakes`) and calls the resolver. The loop then delivers the wake at the boundary and the Agent's next model request goes out.
  - **Wake kinds and messages (exact).** `job_completed` → the **Job's completion message**, purpose `job-completed`, `jobId` + `waitWakeId` on the entry (one message, not two: `pendingJobNotices` now excludes a Job a `wait_wakes` row claims); `human_message` → the Operator's message itself (purpose `human`, `humanMessageId`, **no wake row** — `human_messages` is the durable record); `timer` → `wait-wake`, `Your wait is over: <n> ms passed, the timeout you set. Nothing else happened while you waited. …`; `child_finished` → `wait-wake`, `## Subagent sa-1 finished (<status>)` + the outcome lines + what to do next. Boundary order after a turn: wake → Job notice → human message → nudge.
  - **Exactly-once.** The wake row is created before the sleeper is released; the transcript entry carries `waitWakeId`; `onMessage` marks the wake delivered, `#pendingWaitWake` marks it from an existing entry after a crash. `createWaitWake` is INSERT OR IGNORE on `(session_id, agent_slot, kind, ref)` and returns the existing row, so a recovery that replays `#startSubagents` → `#childFinished` records nothing twice. **Durable deadline**: `deadline_at` is absolute (computed when the call is accepted); a recovered wait re-arms from it (`#waitOfPhase` reads the row, else derives from the last `wait` tool result's `at` + the timeout). A wait whose deadline passed while the daemon was down wakes at once (tested with a SIGKILL).
  - **Recovery and `inspectPhase`.** `inspectPhase` gained `next: "wait"` (a non-error tool result whose `toolName` is `wait`, with `spec.waitTool` defaulting to `WAIT_TOOL_NAME`) — the Agent is waiting, not a turn without a control tool, so it is **never nudged**. `#phase` maps it to `step = {kind: "resume-wait"}`, which delivers what is owed (`#boundaryStep`) or re-enters `#putToWait` with `#waitOfPhase`. **Do not add a `wait` tool name to any Workflow state's `legal` list** — handoff counting (`spec.legal.includes`) would then count wait calls as handoffs.
  - **Pause / abort / close / end.** Pause: the wake still arrives; the message goes into the transcript and the next request parks at the pause gate (nothing is delivered twice). Abort: `#releaseSleepers` + `clearSessionWaits` + the timer cancelled; a later message is `409 invalid_state`. Close: `#bus.close()` cancels every timer and every sleeper is released, the wait and wake rows **stay** for the resume. A Session that is over (completed/failed/aborted, or `#discardRun`) calls `clearSessionWaits`; `archiveSession` keeps the rows (they are empty for a terminal Session) and `delete`/`purge` cascade them.
  - **Container and Provider rules.** Waiting = idle (`#setAgentIdle(true)` in `#putToWait`, `false` on wake), so the idle monitor stops the Container after the grace unless `#hasLiveJobs`; a live Job keeps it. On wake, `PhaseSpec.refreshView` (`#runPhase` supplies it) re-opens a throw-away view of the Sandbox for `read-only`/`scratch` views so what a Subagent integrated while the Agent waited is visible; persistent Overlays and Review views of a Checkpoint are never refreshed. No Provider slot: no request is made while waiting; `ProviderLimiter.inFlight()` (new, for tests) reports `{provider, models}` and a waiting Agent is in neither.
  - **Background Subagents (`wait: false`).** `parseSubagentProposals` returns `{ok, children, wait}`; the multi-task transition calls `host.startSubagents(requests)` and sets `data.opening = "spawned"`, `data.spawned = ids`, `data.lastOutcomes = []`. `#startSubagents` runs `#runSubagents` as a background promise tracked in `running.background` (a tree-limits refusal still throws synchronously); when it settles, `#childFinished` records a `wait_wakes` row (`kind: child_finished`, ref = subagent id) for the **parent Agent** (`agentKeyOf(scope.id, scope.lastAgent)`) and publishes on the bus. The `subagent-spawned` opening is purpose `subagent-spawned`. `submit_result` sets `data.outcomes = host.subagentOutcomes()` (finished children of this scope, in proposal order, `parent === scope.id`) so the reviewer sees background children. A Session that completes with `running.background` non-empty sets `running.stopping = true`, releases sleepers, and waits up to 10 s for the children to unwind before disposing Containers (`#checkStopped` throws `SessionClosed` on `stopping`).
  - **For 31 (GitHub `watch`):** add the kinds to `WAIT_EVENT_KINDS` in `src/sessions/bus.ts` and to `parseWaitArgs`'s list (its message enumerates the kinds), publish them from the poller with `{kind, sessionId, agent, ref}`, and decide whether a wake row is needed (a Job/timer-like wake needs `#recordWake` to make one; a durable-notice kind like `human_message` does not). `watch` itself is a new control tool: give it `sleep: false` (it sets `handoff`) and let the Factory record the subscription. A `wait` whose `for` names a GitHub kind then inherits pause/abort/durability/container rules unchanged.
  - **For 26–29 (compaction):** a waiting Agent makes no request, so nothing compacts and no usage is recorded while it waits; the wake message is an ordinary `user` message (purposes `wait-wake`/`job-completed`/`human`) — treat them like any Factory message when summarising, and keep the exactly-once lookups (`#pendingJobNotice`, `#pendingHumanMessage`, `#pendingWaitWake`) reading the **whole transcript** (`agent.entries`), not the compacted context. `inspectPhase` reads the whole transcript too.
  - **For R3:** review the decisions below. Watch for: two `#openPhaseView` calls per wake for throw-away views (a Container restart), `running.stopping` being set only around the completion path, and `#startSubagents` using `scope.lastAgent` (the Agent whose phase ran last in that scope) to address the parent.
  - **For 14 (disk):** `agent_waits`/`wait_wakes` rows are tiny and cascade with the Session; a Session that is over keeps none. `archive`/`delete`/`purge` leave nothing behind (`delete`/`purge` cascade). No timer outlives the Session or the Factory (`#bus.close()` in `Factory.close()`).
  - **For 16 (CLI):** no CLI surface (`wait` is an Agent tool); `--json` on a Session shows `agents[].status: "waiting"`; a new `TranscriptPurpose` value appears in transcript pages (`wait-wake`, `subagent-spawned`).
  - **For 11 (Dashboard):** `.status-waiting` CSS, the Session page's `agent-status-<slot>` badge says `waiting`, `session-active-agents` (overview) says `worker (waiting)`, `primaryAgentSlot` picks a waiting Agent too. `test/dashboard-waiting.test.ts` is the Playwright test.
  - **Tests added (26; suite is 525 = 499 + 26).** `test/wait-factory.test.ts` (15: 8 unit + 7 in-process Factory), `test/wait-e2e.test.ts` (6, real daemon + rootless Podman), `test/wait-container-e2e.test.ts` (3), `test/dashboard-waiting.test.ts` (1, Chromium), `test/parallel-subagents.test.ts` (+1 for `wait: false`). Additive fixture edits: `test/jobs-unit.test.ts` + `test/usage-cost.test.ts` (`SCHEMA_VERSION` 18 → 19), `test/parallel-subagents.test.ts` (`parseSubagentProposals` expectations gained `wait`, the fake host's `subagentOutcomes`), `test/multi-task.test.ts`, `test/planned-one-shot.test.ts`, `test/tree-limits.test.ts`, `test/workflow-engine.test.ts`, `test/workflow-author-api.test.ts` (fake hosts gained `startSubagents` + `subagentOutcomes`). **One pre-existing flake fixed on the way:** `test/jobs-e2e.test.ts`'s `job_kill` test could see the Job marked `failed` instead of `killed` when the Job watcher's 200 ms tick landed between the runner's exit file and the kill's own read; `#killJob` now `untrack`s the Job before it signals and tracks it again if the Job survives.
  - **Gotchas:** (1) The faux script is read when an **Agent** is opened, so a test with two daemons/Sessions in one daemon can rewrite the script file between the launches to give each its own turns (that is how the concurrency-1 slot test does it). (2) An in-process `Factory` has no faux Provider row until `factory.providers.ensureBuiltinProviders()` is called — without it `limiterFor("faux")` is null and no limit applies. (3) `inspectPhase`'s `wait` reading needs the wait tool result to be the **effective tail** of the phase: a wake message after it makes it `continue`. (4) `#putToWait` is awaited inside `#phase`'s loop, so a `Factory.close()` while an Agent waits releases the sleeper and the phase's `finally` sets the Agent idle; the wait row is deliberately **kept** for the resume (only `!running.closed` clears it). (5) A conversational `wait` inside `#runHumanTurn` is refused (`Correction: it is not the …'s turn`): `state.activeSlot` is null there. (6) Two `wait` calls in one turn → the second gets the usual "you already called wait in this turn" Correction. (7) `test/parallel-subagents.test.ts`'s `fakeEffects` now hands out `sa-1`/`sa-2` ids from `startSubagents`. (8) `WAIT_EVENT_KINDS` is the single list for validation; the timer kind is added to a wait's kinds whenever a `timeout` is given.
  - **Environment/timings:** host Pop!_OS, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB, load 1.3–2.9, all runs `TMPDIR=/dev/shm/tmp`. `test/wait-factory.test.ts` alone ~1.5 s; `test/wait-e2e.test.ts` alone (with the global setup) ~17 s (the SIGKILL test alone 6 s); `test/wait-container-e2e.test.ts` alone ~12 s; `test/dashboard-waiting.test.ts` alone ~1 s. Full-suite numbers are in the acceptance demo below.

- **26 (read before 27–29, R3, 11 and anything that adds a model call outside an Agent's transcript; the API is `docs/v2/api.md` → "Context compaction (ticket 26)", the authoring contract `docs/v2/compaction.md`, the decision `docs/adr/0011-compaction-is-a-pure-transform-before-each-request.md`):**
  - **Where the code is.** `src/compaction/tokens.ts` (`CHARS_PER_TOKEN`, `contextBudgetFor`, `estimateMessageTokens`, `estimateMessagesTokens`, `needsCompaction`, `budgetVerdict`, `ContextBudget`), `src/compaction/types.ts` (the seam: `CompactionStrategy`, `CompactionResult`, `CompactionModel`, `CompactionModelRequest/Response`, `CompactionStrategyEntry`, `CompactionRecord`, `CompactionOutcome`, `CompactionProvider`), `src/compaction/truncate.ts` (v1's heuristics ported + `truncationStrategy`, `repairPairing`, `trimToTokenBudget`), `src/compaction/registry.ts` (`CompactionRegistry`, `defaultCompactionRegistry`, `DEFAULT_COMPACTION_STRATEGY`, `truncationEntry`, `PLANNED_COMPACTION_STRATEGIES`, `COMPACTION_STRATEGY_NAME`), `src/compaction/provider.ts` (`createCompactionProvider`, `compactionRecordId`, `compactionUsageKey`), `src/compaction/index.ts` (the one import for a strategy author). Factory side: `Factory.#compactionStrategies` (`FactoryOptions.compactionStrategies`), `#resolveCompaction` (launch validation), `#compactionProviderFor` (in `#openAgent`), `compactionStrategyList()`, `compactions(sessionId, slot)`, `#publishCompaction`; `compactionModelHandle`/`resolveCompactionModel`/`compactionModelSlotKey` are module-level in `src/sessions/manager.ts`. The runtime hook is `OpenConversationOptions.compaction` (`src/runtime/types.ts`), called in `PiAgentRuntime`'s `streamFn`. Schema: `CompactionBinding`/`ResolvedCompactionBinding`, `ResolvedSlotBinding.compaction`, `SlotBinding.compaction`, `Compaction`, `CompactionListResponse`, `CompactionStrategyInfo`, `CompactionStrategyListResponse`, `CompactionEvent`; store migration **20** (`compactions`), `SCHEMA_VERSION` **20**. Routes `GET /api/sessions/{id}/agents/{slot}/compactions` and `GET /api/compaction-strategies`; event kind `compaction` (`EventHub.compaction`, `FactoryEventSink.compaction`, matched like `job.updated`). Web: `web/src/api.ts` (`Compaction`, `CompactionStrategyInfo`, `fetchCompactions`, `fetchCompactionStrategies`, `CompactionEvent`), `TranscriptView.tsx` (Compaction panel), `SessionsView.tsx` (per-Slot strategy select + compaction model field), `styles.css`.
  - **For 27–29 (the strategies):** register through `FactoryOptions.compactionStrategies` (the daemon passes nothing today, so a name nothing registered is `400 unknown_compaction_strategy`) and read `docs/v2/compaction.md` first. The signature is `(messages, budget, compactionModel?) => { messages, notes? }`, **pure**, synchronous or async; the framework runs it **at most once per request** and never on its own output (a result still over `budget.promptBudget` goes out with `overBudget: true`). `budget.promptBudget` is the number to fit; `budget.contextWindow` and `budget.maxOutputTokens` are there for a "X% of the window" trigger (threshold-summary). `test/helpers/compaction.ts` (`expectCompaction`, `FauxCompactionModel`, `pairingProblems`, `bootstrapOf`, message factories) is the shared invariant helper: it deep-freezes the input, checks the bootstrap stayed first, pairing, the budget fit and determinism. **Handoff restart (29) is the one strategy the framework cannot express as a transform**: it must replace the Agent's context, not one request's — it needs runtime support (`AgentRuntime` opening a fresh conversation from the stored messages, which today are the whole transcript) and its own decision. **Triage walk (28)** must build its ~20-interaction windows from `messages`; nothing is cached for it, and `CompactionModel.complete` takes the whole conversation it wants to send as `messages` with a `systemPrompt` (which is how a cached prefix is expressed).
  - **For 13/22 (usage, budget):** a compaction-model call goes through `Factory.recordUsage({requestKey: "aux:compaction:<session>:<slot>:<seq>:<call>", …})`; the row's cost is taken at the model's current price, rolls up everywhere, and counts towards the token budget automatically (the check is inside `recordUsage`). The keys are **deterministic** (the compaction's ordinal `seq` comes from `countCompactions + 1`, the compaction record's id is `cmp_<session>_<slot>_<seq>` and its insert is `ON CONFLICT(id) DO NOTHING`), so a retried request after a crash re-lands on the same keys and is not billed twice. `test/compaction-factory.test.ts` proves the budget block is raised by a compaction model's own usage.
  - **For 25/11 (transcript semantics):** compaction changes **what is sent**, never the transcript: the JSONL keeps every entry (the e2e asserts the whole 100 kB tool output is still there), so `inspectPhase`, `#pendingJobNotice`/`#pendingHumanMessage`/`#pendingWaitWake`, usage dedupe and recovery read the whole transcript as before. A transform runs **after** the before-request gate (a paused or aborted Session compacts nothing and spends nothing) and **after** the pause gate on a waiting Agent (which makes no request at all).
  - **For 11/R3 (Dashboard):** the agent page has the Compaction panel — test ids `compactions` (`data-count`), `compactions-empty`, `compaction` (`data-compaction-id`, `data-seq`, `data-strategy`, `data-over-budget`), `compaction-seq`, `compaction-strategy`, `compaction-tokens` (`"9,000 → 4,000 tokens"`), `compaction-budget`, `compaction-cost` (`"no cost"` when null, else `"$0.0042 (4200 micro-USD)"`), `compaction-model`, `compaction-notes`, `compaction-at`; the launch form has `launch-slot-<slot>-compaction-strategy` (a `<select>`, empty = the default `truncation`) and `launch-slot-<slot>-compaction-model`. R3 can compare strategies with real numbers: `GET /api/sessions/{id}/agents/{slot}/compactions` is the table.
  - **For 16 (CLI):** no CLI surface yet (`--json` on a Session shows `bindings[].compaction`); the two routes and the `compaction` event are there for a later command.
  - **For 14 (disk):** `compactions` rows are tiny and cascade with the Session (`delete`/`purge`); `archive` keeps them. No files on disk.
  - **Tests added (33; suite is 558 = 525 + 33):** `test/compaction-truncation.test.ts` (17, seam 3: counting/budget boundaries, invariants, pairing across drop boundaries with multi-call turns, bootstrap-only budgets, empty/one-message/huge histories, v1 parity, `repairPairing`, registry), `test/compaction-provider.test.ts` (7: the trigger at/over the budget, one-per-request, no thrash, a throwing strategy, usage keys + summed cost, unpriced and silent models, deterministic ids), `test/compaction-factory.test.ts` (5: per-Slot strategy + compaction model with cost rolled into usage and the transcript intact + the log across a restart, the token-budget block, the launch refusals, truncation as the default, the store's log), `test/compaction-e2e.test.ts` (2, real daemon + rootless Podman + faux: the threshold crossing, both compactions' records, the faux trace's compacted request, the full tool output still in the transcript, the daemon log carrying the API's numbers; and the launch validation + `GET /api/compaction-strategies`), `test/dashboard-compaction.test.ts` (1, Chromium: the launch form's per-Slot setting and the panel live + after a reload), plus one in `test/events-hub.test.ts` (the `compaction` event's routing). Additive fixture edits only: `test/jobs-unit.test.ts` + `test/usage-cost.test.ts` (`SCHEMA_VERSION` 19 → 20), `test/workflows-generic.test.ts`'s recording sink (`compaction: () => {}`). No existing assertion changed.
  - **Gotchas:** (1) `estimateMessagesTokens` is a **character** estimate (JSON length / 4): the worker's system prompt alone is ~3 900 tokens, so a `contextWindow` below ~5 000 compacts on the very first request and can only keep the bootstrap (the record says `overBudget: true` — that is the documented behaviour, not a bug). For a compaction that *fits*, pin a window like `{contextWindow: 12000, maxTokens: 2000}` (budget 10 000) and give the conversation a big **tool result** (it clips to 8000 characters ≈ 2 000 tokens) rather than a big assistant text. (2) The threshold is model metadata: `PUT /api/providers/faux/models/m1 {contextWindow, maxTokens}` is the deterministic knob, and `resolveModel` now applies those pins to the faux model (`ProviderService.modelMetadata`), which is new in ticket 26. (3) A compaction model on the faux Provider needs its **own** script key: `agents["worker:compaction"]` (`compactionModelSlotKey(slot)`); it is resolved at **launch** too, so a script without it fails the launch with `400 faux_script_invalid`. The compaction-model handle restarts its faux turn list when the Agent is reopened (a recovered Agent re-reads the script from the start for that key). (4) `CompactionRecord.request` is the ordinal of the request in the **conversation** (the runtime's own counter, never reset by `send`), not the per-run `requestIndex` of `beforeRequest`. (5) A test that registers a strategy with `requiresModel: true` must give the Slot a compaction model or the launch is refused. (6) In-process Factory tests: register `compactionStrategies` in `FactoryOptions`, call `providers.ensureBuiltinProviders()` before timing out on limits, and give `t.after` one hook (close the Factory, then remove the temp dir) — a separate dir hook hits `EBUSY`. (7) `truncationNotes` says "kept the bootstrap and the last turn: nothing else could be dropped" when the budget cannot be met, so a test asserting a compaction fits should pin a window that allows it.
  - **Environment/timings:** host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB, `TMPDIR=/dev/shm/tmp`; the host was shared and reached load 48 while this ticket ran (the same in-process test took 0.1 s at load 2 and 32 s at load 48). Test files alone: `compaction-truncation` 0.1 s, `compaction-provider` 0.1 s, `compaction-factory` 1–35 s (load-dependent), `compaction-e2e` 8–11 s (two daemons, one Container), `dashboard-compaction` ~10 s (Chromium + one Container). Suite **558** tests (525 + 33); the two green full runs were 331.3 s and 260.6 s at load 1.8–3.4 against ticket 25's 253–258 s, so the five new files add ~5–25 s of wall time (they overlap with other files under `--test-concurrency=2`) — the whole run-by-run history is in the acceptance demo below.

- **27 (read before 28–29, R3, 11 and anything that adds a per-Slot Compaction option or a strategy that needs the compaction model; the API is `docs/v2/api.md` → "Context compaction (tickets 26–29)" and "The `threshold-summary` strategy (ticket 27)", the contract `docs/v2/compaction.md` → "The `threshold-summary` strategy"):**
  - **Where the code is.** `src/compaction/threshold-summary.ts` (`thresholdSummaryStrategy`, `thresholdSummaryEntry`, `THRESHOLD_SUMMARY_OPTIONS` — `thresholdPercent` default 80 and `oldestPercent` default 50, both whole 1–99 — `THRESHOLD_SUMMARY_PROMPT`, `THRESHOLD_SUMMARY_NOTE_PREFIX` `"[compaction summary: "`, `isThresholdSummaryNote`, `thresholdSummaryNote`/`thresholdSummaryNoteText`, `interactionUnits`, `oldestUnitCount`); `src/compaction/registry.ts` (`defaultCompactionRegistry` = `truncation`, `threshold-summary`, then extras; `checkOptionSpecs`, `resolveCompactionOptions`, `COMPACTION_OPTION_NAME`); `src/compaction/types.ts` (`CompactionOptionSpec`, `CompactionOptions`; `CompactionStrategy` gained a 4th parameter `options?: CompactionOptions`; `CompactionStrategyEntry.options?`); `src/compaction/provider.ts` (`CompactionProviderOptions.options`, frozen and passed as the 4th argument; the record's `usageKey` is now null when the strategy made no model call). Factory (`src/sessions/manager.ts`): `#resolveCompaction` in the order strategy → options → required model → model resolution, `400 invalid_compaction_option`; `ResolvedCompactionBinding.options` is the **effective** record; `compactionStrategyList()` reports each strategy's `options`; `#compactionProviderFor` passes the binding's options; `#childBindings` and the pre-18 fallback use `{ strategy, model: null, options: {} }`. Schema/store (`src/schema.ts`, `src/daemon/store.ts`): `CompactionBinding.options?` (non-numbers fail the schema as `invalid_request`), `ResolvedCompactionBinding.options`, `CompactionOptionSpec`, `CompactionStrategyInfo.options`; `SCHEMA_VERSION` **21**, migration 21 has no SQL (the options live inside `sessions.bindings`; `parseBindings` reads a binding without `options` as `{}`). Web: `web/src/api.ts` (`CompactionOptionSpec`, `ResolvedSlotBinding.compaction`, `SlotBindingRequest.compaction.options`), `SessionsView.tsx` (per-option number inputs `launch-slot-<slot>-compaction-option-<name>` rendered from the specs, placeholder `<default> (default, <min>–<max>)`, `min`/`max`/`step=1`), `SessionView.tsx` (a **Slots** section: `session-slots` (`data-count`), `session-slot` (`data-slot`), `session-slot-name`, `session-slot-definition`, `session-slot-compaction` (`data-strategy`, `data-model`), `session-slot-compaction-options` (`"oldestPercent 25, thresholdPercent 70"`, absent for `truncation`)).
  - **Semantics for 28–29/R3.** X is a share of `contextWindow`: the strategy summarises iff `estimateMessagesTokens(messages) * 100 >= contextWindow * X` (integer math); below X% it returns the input unchanged and makes **no** model call (notes say so). The framework's trigger is still `promptBudget` (ticket 26): pick X at or under the budget's share (the default 80 is; `promptBudget` is at most 75 % of the window when `maxTokens` is a quarter of it and 87.2 % for 128 000 / 16 384) or a context over budget but under X% goes out unchanged with `overBudget: true` (tested at both the seam and Factory level). N cuts the **history** (messages after `bootstrapOf`) into **interaction units** — an assistant message plus the `toolResult` messages right after it, or any other single message — takes the smallest prefix of units whose estimate reaches `ceil(N% of the history's estimate)` (rounded **up** to a whole unit, which is what keeps pairing) and always keeps the newest unit when there are ≥ 2. `repairPairing` is still the final pass. One compaction-model call: `complete({ systemPrompt: THRESHOLD_SUMMARY_PROMPT, messages: <the selected messages> })`, no `maxOutputTokens`. The answer becomes one `user` note `[compaction summary: the oldest N% of the history (M messages)]\n<answer>` right after the bootstrap, `timestamp` = the first summarised message's (deterministic). If the result is still over `promptBudget`, `truncateMessages(result, promptBudget)` runs in-process (**no second model call**); the note's header does not start with `[context compaction `, so `shrinkCompactionNote` never cuts it. A missing or failing model throws → the framework's uncompacted path (no record, no usage row).
  - **For 28 (triage-walk):** declare `options` on the entry and read the 4th argument — `resolveCompactionOptions` and the frozen-options plumbing are generic. The summarisation plumbing (systemPrompt + selected messages in one call, a `user` text note, the `truncateMessages` fit fallback) is copyable but not shared code. Nothing is cached for a strategy: build the ~20-interaction windows from `messages` yourself.
  - **For 29 (handoff-restart):** unchanged — the seam still cannot replace an Agent's conversation; that needs runtime work and its own decision.
  - **For R3 (strategy comparison):** every compaction is a `compactions` row (`strategy`, `tokensBefore/After`, `budget`, `overBudget`, `compactionModel`, `costMicros`, `usageKey`, `notes`). threshold-summary's notes are `below the X% threshold (T of W tokens): the context was left unchanged`, `only the bootstrap is in the context: nothing to summarise yet`, and `summarised the oldest N% of the history (M messages) into one note` (plus `, but still over the budget (A > B): <truncation's line>` when the fallback ran). A comparison harness can replay one transcript through all four strategies at seam 3.
  - **For 13/22:** unchanged — compaction-model usage rows are `aux:compaction:<session>:<slot>:<seq>:<call>`; `usageKey` and `costMicros` are null when no call was made (a below-X% run logs a row with `overBudget: true` and both null). `test/compaction-threshold-summary-factory.test.ts` proves the token-budget block by the compaction call (tokenBudget 400; the Agent's own turns are 250 tokens, the compaction call adds 450).
  - **For 11:** the launch form and Session page test ids are above; `bindings[].compaction.options` is on the Session record and every `session` event. The option inputs' `min`/`max`/`step` make the browser refuse an out-of-range value before any request; the API's `400 invalid_compaction_option` is tested over HTTP (`test/compaction-e2e.test.ts`) and in-process (`test/compaction-threshold-summary-factory.test.ts`).
  - **For 16:** `--json` prints `bindings[].compaction.options`; there is no CLI flag for compaction yet.
  - **For 14:** nothing on disk; the options live in `sessions.bindings`.
  - **Gotchas:** (1) `estimateMessagesTokens` is the **sum** of each message's `ceil(JSON.length / 4)` — tune a fixture message by message, not the whole JSON string. (2) The faux trace records a compaction model's request under slot `<slot>:compaction` with a `system` message first (the `systemPrompt` is normalized into the context): assert the summarised segment on `messages[1]`, and remember the bootstrap is NOT in it. (3) A child Agent's compaction model key is `<agentKey>:compaction` (e.g. `sa-1.critic:compaction`). (4) A run below X% is still a `compactions` row (the framework logs every run of a strategy): `tokensBefore === tokensAfter`, `overBudget: true`, `compactionModel` set, `costMicros`/`usageKey` null. (5) A child-inheritance test on `multi-task`: the root's Slots are only `orchestrator` and `reviewer`, so a child's worker-role Slot cannot inherit a Session binding by Role; use a child reviewer Slot (inherits the Session's `reviewer` binding) and script `reviewer:compaction` turns too, because the root reviewer opens with the inherited model as well. (6) A Worker-only `submit_result` script with window 8 000 / maxTokens 1 000 compacts at request 3 (context 7 279 tokens); window 6 000 / 1 000 compacts at request 2 (6 106 tokens).
  - **Tests/timings:** 587 tests (558 + 29: 19 seam-3 `test/compaction-threshold-summary.test.ts`, 6 in-process Factory `test/compaction-threshold-summary-factory.test.ts`, 2 Playwright `test/dashboard-threshold-summary.test.ts`, 2 in `test/compaction-provider.test.ts`). Additive fixture edits: `test/compaction-e2e.test.ts` (strategy list + `options`, resolved compaction `options`, HTTP `invalid_compaction_option`/`compaction_model_required`), `test/compaction-truncation.test.ts` (default registry names), `test/compaction-factory.test.ts` (unknown-strategy message), `test/jobs-unit.test.ts` + `test/usage-cost.test.ts` (`SCHEMA_VERSION` 21). Timings are in the acceptance demo below.

- **28 (read before 29, R3, 11 and anything that touches the Compaction strategies, the compaction-model request shape or the interaction grouping; the API is `docs/v2/api.md` → "The `triage-walk` strategy (ticket 28)", the contract `docs/v2/compaction.md` → "The `triage-walk` strategy"):**
  - **Where the code is.** `src/compaction/triage-walk.ts` (`triageWalkStrategy`, `triageWalkEntry`, `TRIAGE_WALK_OPTIONS` — `windowSize` default 20, whole 1–200 — `TRIAGE_WALK_PROMPT`, `TRIAGE_SESSION_HEADER`, `TRIAGE_NOTE_PREFIX` `"[triage note: "`, `interactionId`, `renderTriageMessage`, `renderTriageSession`, `triageWindowQuestion`, `parseTriageWindowAnswer`, `triageNote`/`triageNoteText`, `isTriageNote`, `TriageDecision`/`TriageDecisionKind`/`TriageWindowAnswer`); `src/compaction/units.ts` (new shared module: `interactionUnits` — moved out of `threshold-summary.ts`, which re-exports it so the old import path still works — plus `historyStartOf`); `src/compaction/registry.ts` (`defaultCompactionRegistry` = `truncation`, `threshold-summary`, `triage-walk`, then extras); `src/compaction/index.ts` (one import). No Factory/schema/store/web change: the T27 option plumbing, `compactionStrategyList()`, `#resolveCompaction`, the compaction log, the usage keys and the launch form's generic option inputs serve `triage-walk` as they are. `SCHEMA_VERSION` stays **21** (options live in `sessions.bindings`).
  - **The request shape (the one thing 29/R3 must keep in mind).** Each window call is `complete({ systemPrompt: TRIAGE_WALK_PROMPT, messages: [prefix, question] })`: `messages[0]` is one `user` message rendering the **whole session** (`renderTriageSession`: `TRIAGE_SESSION_HEADER`, bootstrap lines tagged `[bootstrap]`, each interaction tagged `[iN]`, messages rendered role + `text:`/`thinking:`/`toolCall <id> <name> <args JSON>`), computed once before the loop; `messages[1]` is the window question (`Triage window W of N. It covers interactions: i0, i1.` + the JSON format + the same ids again in order). The system prompt and `messages[0]` are byte-identical on every call; only `messages[1]` differs. The faux trace clips message text at 200 chars (`TRACE_TEXT_LIMIT`), so in an in-process Factory test assert prefix equality on the clipped `messages[1].text` and question differences on `messages[2].text`; the byte-for-byte assertion belongs in the seam-3 test with `FauxCompactionModel` (it records the exact request objects).
  - **Semantics for 29/R3.** Interactions are `interactionUnits(history)` after `historyStartOf(messages)`; ids are `i<N>` with N the global 0-based history index. Windows are consecutive slices of `windowSize` (default 20), last smaller; a history shorter than one window is one window, exactly `windowSize` is one window (no empty trailing), bootstrap-only (no assistant message) makes **no** call and notes `only the bootstrap is in the context: nothing to triage`. Decisions: `keep`; `keep-output` (assistant kept as a call skeleton `{...block args:{}}`, text/thinking dropped, tool results kept; no tool result or no tool call → kept unchanged); `summarize` (one `user` text note `[triage note: interaction iK, M messages]\n<replacement text>`, timestamp of the interaction's first message — never a tool call/result, never a `toolCallId`); `drop` (whole interaction removed). Decisions are per whole unit, so pairing holds by construction (`repairPairing` is not run before the fallback). `malformed` = **number of interactions kept by default** because the output was not usable for them (unusable answer → all of that window; unknown decision / missing id / duplicate id / summarize without text / missing decision → that one). Notes: `triaged N interactions in W windows with C compaction-model call(s): kept a, kept-output b, summarised c, dropped d` + `; malformed: K interaction(s) kept by default for malformed model output` when K > 0 + `, but still over the budget (A > B): <truncationNotes>` when `truncateMessages` ran in-process (no extra model call). Keep `TRIAGE_NOTE_PREFIX` out of the truncation marker (`[context compaction `).
  - **For 29 (handoff-restart):** unchanged — still needs a runtime decision (replacing the Agent's conversation, not a request). The last unregistered SPEC name: `defaultCompactionRegistry` now holds three, `handoff-restart` is the only `400 unknown_compaction_strategy` left; add its `PLANNED_COMPACTION_STRATEGIES`-documented entry to the registry when it lands, and update the pinned list in `test/compaction-truncation.test.ts`, `test/compaction-threshold-summary-factory.test.ts`, `test/compaction-factory.test.ts` and `test/compaction-e2e.test.ts` (all four now name `handoff-restart` as the unknown strategy).
  - **For R3 (comparison harness):** all four strategies replay one recorded transcript offline at seam 3; triage-walk needs a scripted answer per window (`FauxCompactionModel` answers are consumed in call order; for the `expectCompaction` determinism run script every answer twice or set `twice: false`). `compactions` rows for triage-walk carry the summed `costMicros` over its window calls and `usageKey` when ≥1 call was made; `notes` strings differ per strategy, so compare `tokensAfter` and `overBudget` rather than notes.
  - **For 13/22:** a triage-walk compaction with `ceil(n / windowSize)` windows makes that many model calls, each its own usage row `aux:compaction:<session>:<slot>:<seq>:<call>` (call = 1, 2, … in window order). The token-budget check runs inside `recordUsage` on the first new row, so a mid-compaction block can pause the Session while the remaining window calls still complete (they are inside one `compact()`); `test/compaction-triage-walk-factory.test.ts` asserts the block and both rows.
  - **For 11:** nothing new to build — `triage-walk` appears in the strategy select, its `windowSize` input is rendered from the option spec (`launch-slot-worker-compaction-option-windowSize`, placeholder `20 (default, 1–200)`), the Session page shows `windowSize 2` in `session-slot-compaction-options`, and the Compaction panel shows the row (`data-strategy="triage-walk"`, cost `$0.001 (1000 micro-USD)` for two calls). `test/dashboard-triage-walk.test.ts` is the Playwright test.
  - **For 16:** no CLI change (`--json` prints `bindings[].compaction.options`).
  - **Gotchas:** (1) A conversation whose only non-bootstrap message is a **user** message has NO assistant message, so `historyStartOf` is -1 and everything is bootstrap → "only the bootstrap…" with no call; put an assistant turn before a nudge in a fixture that wants the nudge triaged. (2) The one-shot worker at request 3 has **four** interactions (draft, nudge, second draft, nudge), not three: with `windowSize 2` the answers must cover `i0..i3`. (3) `truncateMessages` may insert its `[context compaction removed N older messages …]` note immediately after the bootstrap, so `bootstrapOf(result)` is no longer equal to the original bootstrap after a fallback — assert `result.messages.slice(0, 2)` (or the bootstrap length) instead. (4) `FauxCompactionModel`'s default usage is 120/30; set `usage: { input: 400, output: 50 }` on the answers when asserting a 500-micro-USD-per-call cost. (5) The Dashboard formats 1000 micro-USD as `$0.001`, not `$0.0010`.
  - **Tests/timings:** 626 tests (587 + 39: 31 seam-3 `test/compaction-triage-walk.test.ts`, 5 in-process Factory `test/compaction-triage-walk-factory.test.ts`, 2 Playwright `test/dashboard-triage-walk.test.ts`, 1 additive in `test/compaction-threshold-summary.test.ts` for the one-interaction boundary). Additive fixture edits: `test/compaction-e2e.test.ts` (strategy list + `triage-walk` entry, unknown launch names `handoff-restart`), `test/compaction-truncation.test.ts` (registry names), `test/compaction-factory.test.ts` and `test/compaction-threshold-summary-factory.test.ts` (unknown-strategy messages list `triage-walk`). Seam tests 70 ms; factory 1 s; dashboard 12 s. Full-suite timings are in the acceptance demo below.
  - **Also recorded in this ticket** (small review cleanups assigned to 28): `docs/v2/compaction.md`'s threshold-summary N rule now states the single-interaction boundary (with the additive seam test), and `test/wait-container-e2e.test.ts`'s container-id race is added to "Flakes to fix in R3" below.

- **29 (read before R3 and anything that touches the Compaction strategies, the Agent's conversation, the transcript's replayed history or the recovery path; the API is `docs/v2/api.md` → "The `handoff-restart` strategy (ticket 29)", the contract `docs/v2/compaction.md` → "The `handoff-restart` strategy (ticket 29)", the decision `docs/adr/0012-a-handoff-replaces-the-agent-conversation.md`):**
  - **Where the code is.** `src/compaction/handoff-restart.ts` (`handoffRestartStrategy`, `handoffRestartEntry`, `HANDOFF_RESTART_STRATEGY`, `HANDOFF_NOTE_PROMPT`, `HANDOFF_NOTE_HEADER`/`HANDOFF_NOTE_PREFIX`, `HANDOFF_STATE_HEADER`/`HANDOFF_STATE_PREFIX`, `HANDOFF_CONTINUE_TEXT`, `HANDOFF_EMPTY_NOTE_TEXT`, `HANDOFF_NO_STATE_TEXT`, `HANDOFF_NOTE_CLIPPED`/`HANDOFF_STATE_CLIPPED`, `HANDOFF_MIN_NOTE_CHARS` 200 / `HANDOFF_MIN_STATE_CHARS` 100, `handoffBootstrap`, `handoffFreshContext`, `handoffNoteMessage`/`handoffStateMessage`/`handoffContinueMessage`, `isHandoffNote`/`isHandoffState`/`isHandoffContinue`/`isHandoffMessage`, `normaliseHandoffNote`); `src/compaction/types.ts` (`CompactionRunContext`, `CompactionHandoff`, `CompactionHandoffEntry`, `HandoffPurpose`, `CompactionResult.handoff`, `CompactionOutcome.handoff`, `CompactionStrategyEntry.handoff`, the strategy's 5th argument); `src/compaction/provider.ts` (`CompactionProviderOptions.agentModel` and `.sessionState`, the handoff in the outcome); `src/compaction/registry.ts` (four built-ins, `handoff: true` is kept on the entry); `src/sessions/handoff-state.ts` (`renderHandoffState`); `src/sessions/handoff-replay.ts` (`findHandoffBoundary`, `replayedEntries`); `src/runtime/pi-agent-runtime.ts` (`#applyHandoff`, `#handoff`, the `prepareRequest` hook); `src/sessions/manager.ts` (`#openAgent` replays `replayedEntries(entries)`, `#compactionProviderFor` resolves the Agent-model handle and the state renderer when `entry.handoff`, `#handoffState`, `#resolveCompaction(slotId, requested, slotModel)` resolves the note writer at launch); `src/schema.ts` (three `TranscriptPurpose` values, `TranscriptEntry.handoffId`); `src/transcripts/transcript.ts` (writes `handoffId`); `web/src/api.ts` (the purpose union, `handoffId`). `SCHEMA_VERSION` stays **21** — no SQL change, no migration.
  - **The 5th argument and the handoff result (keep both additive).** `CompactionStrategy = (messages, budget, compactionModel?, options?, context?: CompactionRunContext) => CompactionResult`; `CompactionRunContext = { sessionState?: string }` (frozen by the provider, rendered only for a `handoff` entry). `CompactionResult.handoff = { entries: { purpose, message }[] }`; the provider adds the id and hands the runtime `CompactionOutcome.handoff = { id, entries }` where `id` is the compaction record's id (`cmp_<session>_<slot>_<seq>`). `CompactionStrategyEntry.handoff?: boolean` is internal (NOT in `CompactionStrategyInfo`), so `GET /api/compaction-strategies` only grew the fourth strategy's row.
  - **What the runtime does with a handoff (ADR-0012), and what a later ticket must not break.** (1) `agent.state.messages = fresh` (the fresh context becomes the conversation at once); (2) `#handoff = { messages, priorLength: state.messages.length }` and pi's `prepareRequest` hook swaps the loop's own array for `fresh + current.slice(priorLength)` at the next request of the same run — so an answer/tool result of the handoff's own request survives; (3) the handoff's `entries` are recorded through `onMessage` (so the transcript, the live `transcript.entry` events and `entries` all see them) with `source: "factory"`, the entry's purpose and `handoffId`; (4) `#handoff` is cleared in `send()` and `continue()`; `#refused` and the pause gate are untouched (a paused Agent compacts nothing, so it never hands off). `pi`'s `Agent.state.messages` setter copies the array; the loop's `currentContext` is the second copy you must not forget.
  - **Recovery, and the one place the replay differs from the transcript.** `#openAgent` builds `history` from `replayedEntries(entries)` (bootstrap + **last** handoff group + everything after), not from every entry. The rest is unchanged: `consumed` counts assistant entries in the **whole** transcript, `openToolCalls` runs on the replayed history, `entries` (and so `agent.entries`, `inspectPhase`, the `wait`/Job/child lookups, usage dedupe) is still the whole transcript. A failed/aborted tail turn is still popped before `open`; a recovered Agent whose fresh context ends with the instruction to continue gets `inspectPhase` → `next: "continue"` → `conversation.continue()`, which is exactly what a crash after a handoff produces.
  - **Session state:** `renderHandoffState({session, slot, role, agentId, at})` → `workflow:` / `session:` / `status: <status> (paused: no|yes)` / `agent: <slot>, role <role>, agent <id>` / `plan: none | <status>, version N, "<title>": D of T tasks done (t1 done, …)` / `subagents: none | N (c status, …)` / `usage: T tokens, C micro-USD` / `token budget: none | B tokens (T used)` / `at: <ISO>` (the only clock-reading line). It is rendered **when the compaction runs**, so it says what is true at the handoff (`#handoffState` reads the Session row and `#sessionOf`).
  - **The note writer and the faux script.** With no `bindings.<slot>.compaction.model` the note writer is the Agent's own model, resolved at **launch** and again at Agent open under the faux key `<slot>:compaction` (a child Agent: `<subagentId>.<slot>:compaction`) — so a `handoff-restart` Session's faux script needs `agents["worker:compaction"]` as well as `agents["worker"]`, and a script without it is `400 faux_script_invalid` **at launch** (nothing created). A named compaction model on that binding overrides the writer. The record's `compactionModel` stays what the Slot **named** (null here); `costMicros`/`usageKey` are the note call's (`aux:compaction:<session>:<slot>:<seq>:1`); `notes` = `wrote a handoff note (N characters) with <model spec> and restarted in a fresh context: bootstrap + note + session state, T tokens` (+ clipping/placeholder/over-budget clauses). The note call runs through the compaction-model handle, so Provider limits apply and its usage counts towards the token budget.
  - **For R3 (the comparison harness).** All four strategies now replay one recorded transcript at seam 3. `handoff-restart` is the one that needs a scripted note model (`FauxCompactionModel` answers are consumed in call order — script two copies or `twice: false`) and it emits a **fresh context** rather than a compacted one: its `result.messages` has no assistant/tool messages at all (pairing is trivially empty), its `tokensAfter` is the fresh context's estimate, and `expectCompaction` checks the **handoff bootstrap** (bootstrap minus the previous handoff's messages) for a result that carries a `handoff`. For the harness's "one transcript, four strategies" table, pass `context: { sessionState: <fixed text> }` so the state message is deterministic; `handoffBootstrap(messages)` is exported if the harness needs the comparison baseline. `notes` differ per strategy as before.
  - **For 30/31/32/33 (GitHub, planner, epic):** nothing in the compaction seam changes; a Slot binding `handoff-restart` works for a child Agent too (its note writer is scripted under `<subagentId>.<slot>:compaction`) but no test covers a child Slot's handoff yet — the Session-own Slot is the tested path. Extra POSTs (a human message, a GitHub comment message) after a handoff are ordinary `send()`s on the replaced conversation.
  - **For 11/16:** nothing to build. The launch form lists `handoff-restart` without the `(needs a compaction model)` suffix and with no option input; the agent page shows the row (no `compaction-model` cell when the Slot named none), the notes line, and the three transcript entries with `· handoff-note`, `· handoff-state`, `· handoff-continue`; the CLI is unchanged (`--json` prints the Session, `bindings[].compaction.strategy: "handoff-restart"`).
  - **For 14:** the transcript grows by three entries per handoff and the JSONL keeps the pre-handoff history (nothing new on disk: the history was there anyway). No new files, no new columns.
  - **Gotchas:** (1) The faux **trace** clips every message's text at 200 characters and never shows a system message's text nor a tool call's arguments — assert the Session state's later lines and the note on the **transcript** entries (`handoffId`), and assert "the old history is gone" with a sentinel that sits in the first 200 characters of a message before the handoff; a command string lives in the assistant's toolCall arguments, so look for the tool **output** in a request (`1\n2\n3…`) or for the command in the transcript. (2) A note-writing call is traced under the slot `worker:compaction` — filter the trace by slot when counting the Agent's own requests (a worker's own requests are `slot === "worker"`). (3) `expectCompaction` runs the strategy twice for determinism, so `FauxCompactionModel.calls` is 2 after it: script the same answer twice and assert both requests are identical. (4) `{ ...fauxCompactionModel, spec: "x" }` loses the class methods — wrap `complete` instead. (5) In an in-process recovery test the aborted turn of a graceful `close()` may or may not be recorded: script the same turn twice at the crash point (once with `delayMs`), as ticket 19's notes say; the recovered Agent lands on either index. (6) The handoff entries are `source: "factory"`; `inspectPhase` ignores purposes other than the phase's own and `nudge`, which is why they cannot nudge or advance a Workflow. (7) `docs/v2/compaction.md`'s bootstrap invariant now reads "minus the messages a handoff inserted", and the **glossary check** flags the two-word phrase the glossary reserves for a Control tool (it triggered on my own prose six times) — the Avoid list is a trap here; say "the messages a handoff inserts" / "the handoff's entries".
  - **Tests/timings:** **657 tests** (626 + 31: 14 seam-3 `test/compaction-handoff-restart.test.ts`, 5 in-process Factory `test/compaction-handoff-restart-factory.test.ts`, 4 real-daemon + Podman `test/compaction-handoff-restart-e2e.test.ts`, 5 `test/handoff-replay.test.ts`, 2 `test/handoff-state.test.ts`, 1 Playwright `test/dashboard-handoff-restart.test.ts`). Seam 0.1 s; factory 1.6 s (one 1.5 s `delayMs` turn for the crash point); e2e 31–84 s wall depending on load (3 Podman Sessions each); browser 21 s. The additive fixture edits are listed in `docs/v2/api.md` → "Tests (ticket 29, `handoff-restart`)": the four unknown-strategy pins now name `no-such-strategy`, and the registry / strategy-list pins in five files gained `handoff-restart`. Full-suite timings are in the acceptance demo below.

- **R3 (read before R4, R5, 30–34 and anything that touches a test's wait budget, the generic tools' execs, the compaction harness or the docs):**
  - **Where the R3 code is.** `scripts/v2/compare-compaction.ts` (the offline comparison harness; `--help` is its own doc) and its fixture `scripts/v2/fixtures/long-transcript.jsonl` (87 entries, 237 967 bytes; generated by `node scripts/v2/make-transcript-fixture.mjs`, deterministic, no Podman/network); `test/compare-compaction.test.ts` (2 tests, spawns the script with a clean environment and checks the table, the JSON, the numbers against the strategies and the options); `src/tools/generic.ts` (`execFile`, `isSilentFailure`: an **idempotent** Factory file exec that returns exit code 1 with empty stdout and stderr is run once more); `src/container/managed.ts` (`ManagedContainer.removing`: true while a removal is in flight) and `#stopIdleContainer` using it; `src/container/podman.ts` (`PodmanContainer.remove` retries a failed `podman rm` once and logs a persistent failure); `test/tool-exec-retry.test.ts` (5 tests), `test/podman-remove-retry.test.ts` (1 test, a fake `PAT_A_MAT_PODMAN` binary) and one new `ManagedContainer` test in `test/parallel-tools.test.ts`.
  - **The harness reuses the real code, never a copy:** `defaultCompactionRegistry()`, `replayedEntries`, `contextBudgetFor`, `estimateMessagesTokens`, `resolveCompactionOptions`. The compaction model is `OfflineCompactionModel` (scripted deterministic answers for `THRESHOLD_SUMMARY_PROMPT`, `TRIAGE_WALK_PROMPT` and `HANDOFF_NOTE_PROMPT`); the `handoff-restart` Session state is rendered from the transcript. Defaults: context window 32768, max tokens 4096 (prompt budget 28672), strategy defaults 80/50 and windowSize 20. `--transcript <path>` or a positional path for the human's own transcript; `--context-window`, `--max-tokens`, `--threshold-percent`, `--oldest-percent`, `--window-size`, `--json`, `--help`. Documented in README ("Comparing compaction strategies") and `docs/v2/compaction.md` ("Comparing the strategies (R3)"); `scripts/**/*.ts` is in `tsconfig.json`, so the harness is typechecked.
  - **The fixture is synthetic**, not captured from a real Podman Session: deterministic message shapes in the daemon's transcript format (system prompt, task, 30 tool turns, a nudge, submit_result + result, every call paired). A real transcript is the human's input (`<home>/sessions/<id>/agents/<slot>/transcript.jsonl`); a torn last line is ignored and reported (`ignoredTrailingLines`).
  - **The waits and budgets the flake fixes raised (do not lower them again without a load measurement):** `waitFor` and `waitForStatus` default **240 s** (was 120), `startDaemonProcess` waits **120 s** for "listening on" (was 60); `provider-limits`' Session waits 120 s and `waitForQueued` 120 s; `waitForJob` 120 s; `jobs-e2e`/`wait-container-e2e`/`recovery`'s explicit 30–90 s waits 120–180 s; the Dashboard/setup browser locator waits are at least 60 s (`timeout: 10_000|15_000|20_000|30_000` → `60_000`, `timeoutMs: 10_000..30_000` → `60_000`). No assertion was weakened; the new positive controls (the stop IS logged after the Job ends; the mixed turn's bash sees a write_file of its own turn) make two of them stronger.
  - **The flake root causes and fixes (details and evidence under R3's decision entry and the M4 summary):** the grace whole-log assertion (the idle stop was logged while a Checkpoint's own `podman rm` was in flight; fixed in the product with `removing`, and the test counts stops in the Job's window); the two grace tests' Jobs are now release-driven (`WAIT_FOR_RELEASE` waits for `/scratch/release`, which the test creates on the host) instead of fixed `sleep 6/8`, and the paused test has spare delayed turns for a late pause; a failed `podman rm` (observed at load 23: the Agent reported its Container stopped while Podman still listed it) is retried once and logged; the read-only orchestrator's `write_file` (Podman under I/O load returned exit 1 with no output at all; `execFile` retries the idempotent file execs once; `bash`, `rg` and the Job signals are not retried); `parallel-tools-e2e` (a `synced` timestamp after all three calls saw each other; the parallel window is measured from it, `< 4500 ms`; the mixed turn's `mix-0` bash waits for `new.txt` written by `mix-3` → `saw-new.txt`; the turn wall is bounded by `6000 + the warm turn's single-exec wall`); `parallel-subagents-e2e` (the advisor's probe: `podman ps` takes 0.1–16 s on a loaded host while the two worker Containers coexisted only ~1.5 s; each child worker's second turn is now a blocking `bash` wait on `/scratch/release`, the poll looks for both live Subagent records + both `-sa-N.worker` Containers in one `podman ps` while they stay blocked — then the test releases them; it fails at once if the Session goes terminal; the blocking bash's `timeoutMs` is 600 s, longer than the poll's 240 s deadline); `wait-container-e2e` (Container id and mounts captured while `AgentSummary.container === "running"` and inspected by that id; 30 s grace shortened to 1.5 s after the capture; a 2.5 s `delayMs` keeps the restarted Container up while its new id's mounts are read; `restarted !== runningId`); the provider-limits, recovery, session-e2e, environments-session, multi-task-tiers and skills-e2e budgets. `waitForNoContainers(label, message?, timeoutMs = 120_000)` in `test/helpers/podman.ts` is the condition wait for "no Container with this label" (29 bare `containersWithLabel(...) === []` assertions in nine files now use it — `podman ps` lags a completed `rm` by seconds on a loaded host), and the long `sleep 47` markers five files matched with a global `pgrep -f 'sleep 47'` got their own durations (`sleep 45/44/46/43/42`, patterns too) so concurrent files under `--test-concurrency=2` cannot see each other's Container process.
  - **`podman ps` is slow, and a fixed-window observation of it is a race (read this before timing any Podman test):** `containersWithLabel` (`podman ps -a --filter label=...`) measured 0.1–16 s per call on this host under load (the advisor's probe; 610/688/922 ms early, 11.8 s and 15.9 s at load 13.5), while two worker Containers coexisted only ~1.5 s. Do not observe a short-lived Container state with one snapshot: hold the state open (a blocking bash or release file) until a condition has been seen, or poll a condition that cannot stop being true. `waitForNoContainers` is the helper for the empty-list case. Also: `ManagedContainer.hasContainer` stays true while a removal is in flight (`.removing`), and a blocking bash tool call must have a `timeoutMs` longer than the poll that will release it (600 s vs 240 s here).
  - **`execFile` (generic.ts) and later tools:** a new generic tool whose exec is **not** idempotent must not use it; a read, a `stat` or writing the same bytes should. `isSilentFailure` requires exit code 1, empty stdout, blank stderr, no timeout/abort/spawn error — the probe's deliberate exit 2 is not retried. A second silent failure still reads `exit code 1`.
  - **Dead-code and glossary checks as R3 left them:** `npx tsc -p tsconfig.json --noEmit --noUnusedLocals` and the same for `web/tsconfig.json` clean; a reference scan of `src`, `web/src`, `bin`, `scripts` and `test` finds only `globalSetup`/`globalTeardown` (Node hooks, referenced by the runner by name) and `type WorkflowRunResult` (re-exported for Workflow authors and documented in `docs/v2/workflows.md`); `bash scripts/v2/check-glossary.sh` checks 294 files (it now also scans `docs/v2/compaction.md` and `*.mjs` scripts).
  - **Gotchas:** (1) the harness's default fixture is 54 721 tokens before compaction; a `--context-window` below ~6 000 leaves the result over the prompt budget (`over budget? yes`) by design. (2) `--window-size 1` asks one triage question per interaction. (3) `ManagedContainer.hasContainer` stays true while a removal is in flight — read `.removing` when "did this call remove it" matters. (4) `idleStopsLogged` in `test/jobs-e2e.test.ts` counts `was stopped after` lines of the daemon log: scope such assertions to a window (the log is global). (5) keep new browser locator waits at `timeout: 60_000`. (6) temporary `test/zz-*.test.ts` copies match `test/*.test.ts` and debug `console.log` leaks into `daemon.output()`: remove both before a full run. (7) the R1/R2 sweep commands are `npx tsc -p tsconfig.json --noEmit --noUnusedLocals`, the same for `web/tsconfig.json`, the export scan, `bash scripts/v2/check-glossary.sh`, `node scripts/v2/smoke-run.mjs` and `cd v1 && npm test`.
  - **What R4/R5 should look at:** the M4 summary's revisit list (handoff-restart's untested child-Slot path, triage-walk's advisory cached prefix, no parallelism cap, compaction after a handoff, the split of the compaction model's price from the Agent's, the harness's synthetic default fixture, the log line the `removing` fix silences).

## Decisions for human review

- **R5:** the final review. **No new feature; no new ADR; nothing in the Out of Scope list was built.** Decisions and findings:
  - **The 104 numbered spec stories, plus the Implementation Decisions, the Testing Decisions and the Out of Scope list, were walked one by one** — the table is under "SPEC traceability (R5)" below: every story is delivered, named with its code and test, or is a gap listed here and in the Final report. Gaps: the setup flow's Git identity step links to `#/identities` instead of creating one inline (story 3); Tiers, Workflow options and the per-Slot advanced settings are launch-time API fields with no Dashboard or CLI control (story 46); the Dashboard launch form has no `autoApproveFinal` toggle and no timeout field (story 48); a Project holds one saved default set rather than several named launch configurations (story 49); `propose_skill_install` exists only in the one-shot Workflow (story 40); `Session.source` is not recorded (Implementation Decisions → Sources); only rootless Podman is implemented behind the `ContainerRuntime` seam; macOS is unproven (the overlay check script and seam 2 have never run there, and CI is Linux only); the smoke run uses the faux Provider, not a real model. `SPEC.md` was not edited.
  - **Docs checked against the code, not just read.** A cross-check script compared: every `METHOD /api/...` the docs name (90) against a running daemon — all served, no 405, no "no API route" (the only two non-routes are the sentence saying there is no `GET /api/mentions` and a README prose colon); every backticked kebab-case token in `api.md`, `README.md`, `smoke-test.md`, `github-setup.md`, `workflows.md`, `compaction.md` and `sandbox-store.md` against `web/src` and `src` — all exist (save an image name, a sample id and a Subagent id in recordings); every `SessionStatus`, `AgentStatus`, `TranscriptPurpose`, `TranscriptSource`, `PauseReason`, `NotificationKind`, `WorkflowName`, `HumanMessageOrigin` value against the docs — all named; every field of every response schema against `api.md` — all present; every error code raised in `src` against the docs — all documented except `unknown_tier`, now named in the `propose_subagent` refusal paragraph; every route the server serves against `api.md` — all documented. The existing doc tests (`test/github-setup-guide.test.ts`, `test/glossary-check.test.ts`, `test/cli.test.ts`) stayed green and were not weakened.
  - **Docs corrected (the mismatches the cross-check found):**
    1. `src/cli/spec.ts`: `--workflow`'s help said "default: one-shot, the only one this build has" — it now names the five Workflows. (User-facing help text; no test changed.)
    2. `README.md`: Requirements now name rootless Podman's prerequisites (`fuse-overlayfs`, `/dev/fuse`, `/etc/subuid` + `/etc/subgid`, a writable `$XDG_RUNTIME_DIR`) and the first-run network pulls; Install notes `npm ci`; the data-directory list gained `daemon.running` and `agent-definitions/`; the Dashboard paragraph names Workflow/Slot bindings, limits, budget, Project, and all pages (Agent definitions, Git identities, Projects included); the Test section says three images (default Environment, nested-Podman base, git base), the one-time `debian:stable-slim` + `hello-world` pulls, and that `TMPDIR` on a tmpfs makes the suite several times faster (292 s against 19m28s measured); the Layout block now lists every `src/` directory and file (11 entries were missing), the extra `scripts/v2/` files and `.github/workflows/ci.yml`.
    3. `docs/v2/api.md`: the intro states `SCHEMA_VERSION` 26; the `LaunchSessionRequest` table is complete (18 fields: added `project`, `identity`, `epic`, `recipients`, `limits`, `tokenBudget`; `workflow` lists all five names; `model` is optional when the Project has one); the `Session` table is complete (`project`, `identity`, `pauseReason`, `recipients`, `archived`/`archivedAt`/`finishedAt`, `usage`, `bindings`, `options`, `limits`, `tokenBudget`, `plan`, `issueSet`, `epic`, `tiers`, `subagents`; the status row names the multi-task, epic and planner states) and the `AgentSummary` line gained `container`, `usage` and `waiting`; the `GET /api/workflows` example shows `options` and its shape, and the Workflow list is the five names; the recipients section now says the Project's `recipients` are used when the launch names none (ticket 30 is done, not "adds"); the `data-tier` claim (no such attribute) was corrected to the `subagent-tier` badge; `unknown_tier` is named; "Deliberately not here yet" lost a stale bullet ("Projects, GitHub and the rest of the Dashboard (tickets 16, 17, 30–34) … the CLI, the service install and the GitHub integration are later tickets") and gained one for the Dashboard launch form's missing final-approval toggle and timeout fields.
    4. `docs/v2/workflows.md`: the built-ins importing the authoring API now include `planner.ts` and `epic-issue.ts`; `watch`'s Binding is one per kind per Agent; the Effects section now separates the Promise-returning effects (`checkpoint`, `integrate`, `deleteNotes`, `installSkill`, `savePlan`, `saveIssueSet`, `runSubagent`, `runSubagents`) from the synchronous checks/reads (`log`, `options`, `limits`, `epic.*`, `skillLookup`, `validateSkillProposal`, `validateSubagentProposal`, `startSubagents`, `subagentOutcomes`).
    5. `docs/v2/sandbox-store.md`: the Cache paths / `.gitignore` Integration exclusions are described as delivered (ticket 08's derived paths + ticket 21's pure matcher, evaluated against the tree the Checkpoint would leave behind, dropped from the Layer); "What is complete, and who builds on it" (was "what later tickets extend") says the later tickets are delivered.
    6. `docs/v2/github-setup.md`: the intro names `api.md`'s `@mention` commands section. `docs/v2/smoke-test.md` §4 step 4 describes the Git identity step as it works since ticket 30 (done once an identity exists, links to `#/identities`) instead of "nothing to fill in yet".
    7. Wording of the per-kind Binding rule: `src/sessions/watch.ts`'s tool description, `src/skills/bundled/github/watching.md` and the `WorkflowHost` comment in `src/workflows/types.ts` said "one pull request or issue at a time"; they now say one Binding per kind (one pull request, one issue), matching ticket 33's change. (The client `watching.md` content hash changes, so the bundled skill refreshes on the next start, as designed.)
  - **GLOSSARY and ADRs.** GLOSSARY's **Binding** entry now states the per-kind rule ("An Agent holds one Binding per kind: at most one to a pull request and at most one to an issue"), keeping the "single pull request or issue" phrase as the per-kind link so `api.md`'s quotation still matches. `docs/adr/0014-mention-commands-are-their-own-event-and-the-factory-decides.md` was corrected where it contradicted the code after the advisor's ticket-34 review: the sweep reads the conversation **and** a pull request's inline review comments (`commentKind`), and its first cycle seeds the **clock** (a comment written since the first cycle is a mention — the old "only seeds its comment cursor" was wrong). No other ADR contradicted a decision: 0004 (polling, never merge), 0007 (Workflows are code, Agent definitions are files), 0008/0009 (Subagents, Tiers, integration), 0010 (event bus), 0011 (compaction pure transform), 0012 (handoff replaces the conversation), 0013 (one API client, credentials by env) all match the code; ADR-0005's four views stand via ADR-0006. No new ADR was needed in R5 because no decision changed in R5. Deliberately left for the human: whether to promote the overlay mount mechanism (prototype findings, ticket 01) and the per-kind Binding widening (ticket 33, now in GLOSSARY + api.md) to ADRs. The `## Waiting` sentence in `src/sessions/environment-prompt.ts` ("an Agent is bound to one pull request or issue at a time") was left unchanged: it is ambiguous rather than false for a pull request or issue alone, and the exact system prompt length is what the tuned compaction-threshold fixtures depend on (open question 5 in the Final report).
  - **Tickets 01 and 02's ticket-file boxes were unticked** although `PROGRESS.md` ticked the tickets long ago. Both files' acceptance boxes were confirmed against the artefacts (`scripts/v2/prototype-overlay.sh` + `docs/v2/prototypes/01-overlay.md` with its verdict and deviations; `scripts/v2/check-macos-overlay.sh` present and documented, never run; `v1/README.md` run-from-`v1` instructions, the root README links `v1/`, v1 229 tests, `pat-a-mat serve` health/token, the Dashboard shell) and ticked; R5's two boxes are ticked with this report.
  - **TODO sweep.** No `TODO`, `FIXME`, `XXX` or `HACK` in `src`, `web/src`, `bin`, `scripts`, `test`, `docs` (PROGRESS included) or `README.md`. No test is skipped unconditionally: the `t.skip` calls are host guards (no non-loopback IPv4, missing `git`/`mkfifo`/`tar`/`python3`/`systemd-analyze`, or no fuse-overlayfs/Podman) and none fired in the green run. Every "not built yet"/"Deliberately not here yet" item is a documented gap (api.md, github-setup.md §9, the M1–M4 summaries, the Final report); the only "not built yet" prose left in `smoke-test.md` is inside the pre-ticket-30 recorded output, marked as such by the note above it. The `## Waiting` prompt ambiguity and the test-only environment knobs are recorded as open questions, not TODOs.
  - **Repository sweep.** 520 tracked files, all text/JSON (no binary, no `.DS_Store`); `git log` on `v2`: every commit after the pre-v2 history starts `T<nn>: ` or `R<n>: ` (the 19 exceptions are v1's own history plus the initial `6030eab v2: add spec, glossary, ADRs, tickets and progress log`); `v1/` has one commit since the freeze (`80a41e6`, ticket 02's move); no real Secret or external call in the tree (test tokens are sentinels like `ghp_T34mentionFactoryToken…`; the real GitHub base URL appears only as the client's default, and tests assert no request leaves loopback; no provider API key or real model is called anywhere).
  - **Two test races found by the fresh-clone run and fixed (tests only; no assertion weakened, no product code changed):** (1) `test/mention-factory.test.ts` read the mention record right after the log line — which is written before the abort and the reply — and saw `received` instead of `replied` on a slow host; it now waits for the record to say `replied` first. (2) `test/dashboard-parallel.test.ts` polled the Subagent tree until statuses were `completed` and then read `data-integration`, which is a store write after the child's Integration is applied (the R4 smoke-run race again); it now waits for the Integration too, and the same wait was added for `sa-1` in `test/dashboard-multi-task.test.ts`. The three files ran 16/16 green alone in 10.3 s and in the green full run.
  - **Fresh-clone procedure (a real `git clone --branch v2` into a temp directory inside `.scratch/r5/`, following only the README, deleted afterwards):**
    - **Clone 1** at `c49e90f` (the doc corrections, before the two test fixes): `npm install` (1.1 s, 119 packages, lockfile untouched), `npm run build` (0.3 s), `npm run typecheck` OK; then `npm test` **with the default environment** (no `TMPDIR`, as the README states) from an empty Podman store: **787/789 in 1175 s (19m35s), load 0.04 → 3.09** — the two failures were exactly the two races above. `/tmp` on disk made each Podman/Chromium test 3–10× slower than the tmpfs runs earlier sessions recorded. Cleanup was complete. (A later 3-file subset run without the global setup left `localhost/pat-a-mat/env:46c6b5910e80` and `debian:stable-slim` behind — the documented single-file gotcha; removed with `podman rmi -f`.)
    - **Clone 2** at `aad919b` (after the two test fixes): `npm ci` (1 s, as CI does), `npm run build`, then `TMPDIR=/dev/shm/tmp npm test` from an empty image store: **789/789 in 292 s** (test time 291.4 s) at load 0.4–1.7. Then the **documented default environment** (no `TMPDIR`, from an empty image store again): **789/789 in 1168 s (19m28s)** at load 1.0–2.9 (`duration_ms` 1166450) — the acceptance criterion run on the disk-backed `/tmp`; the tmpfs run is the same suite four times faster. `cd v1 && npm install && npm test`: **229/229** (~2 s). `TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs`: exit 0 in **36 s**. `npm run typecheck`, `tsc -p tsconfig.json --noEmit --noUnusedLocals`, `tsc -p web/tsconfig.json --noEmit --noUnusedLocals`, the export scan (only `globalSetup`/`globalTeardown`, the Node test hooks) and `bash scripts/v2/check-glossary.sh` (375 files) are clean. After every run `podman ps -a` and `podman images` are empty, no `pat-a-mat-*` directory is left in `/tmp` or `/dev/shm/tmp`, and no daemon or `fuse-overlayfs` process remains. `/` had 70–74 GiB free throughout.
    - **The submitted tree (`6aa0aee`)**: a fresh clone, `npm ci`, `npm run build`, `TMPDIR=/dev/shm/tmp npm test` from an empty image store — **789/789 in 479 s** (test time 475.2 s) at load 1.5–2.0; `cd v1 && npm install && npm test` **229/229**; `node scripts/v2/smoke-run.mjs` exit 0 in **32 s**; `npm run typecheck`, both `tsc --noEmit --noUnusedLocals` runs, the export scan (again only `globalSetup`/`globalTeardown`) and `bash scripts/v2/check-glossary.sh` (375 files) clean; Podman store empty, no `pat-a-mat-*` temp dir, no daemon or `fuse-overlayfs` process afterwards. (The commit that records this line changes only `docs/v2/PROGRESS.md`.)
    - **After the advisor's review corrections (`7cc459f`: the 104-story count and two comments)**: a fresh clone, `npm ci`, `npm run build`, `TMPDIR=/dev/shm/tmp npm test` → **789/789 in 293 s** (test time 291.7 s) at load 1.4–1.5; `cd v1 && npm install && npm test` 229/229; `node scripts/v2/smoke-run.mjs` exit 0 in 34 s; `npm run typecheck`, both `--noUnusedLocals` runs, the export scan and `check-glossary` (375 files) clean; the three doc tests 28/28; Podman store empty, no temp dir, no daemon. (The commit recording this line changes only `docs/v2/PROGRESS.md`.)
    - **What the docs lacked for a fresh machine (now fixed in the README):** the Podman prerequisites, the three test images the global setup builds and the one-time network pulls; the data directory's `agent-definitions/` and `daemon.running`.
  - **For the record — the one documented gap the review deliberately does not fix:** the `## Waiting` prompt sentence (above).

### SPEC traceability (R5)

Every numbered user story of `docs/v2/SPEC.md` (stories 1–104; the five further
numbered lines in the file are the M1–M5 milestones), each in one line with
what delivers it (code, route or file) and the test that proves it. "✓" means
delivered as the story asks; **gap** points at the entry in the Final report's
open questions. `SPEC.md` itself is the snapshot and was not edited.

**Factory and dashboard**

1. One daemon per machine — `src/daemon/server.ts`, `src/cli.ts serve` · `test/daemon.test.ts` ✓
2. systemd user unit / launchd agent — `src/service/{systemd,launchd,install}.ts`, `pat-a-mat install-service` · `test/service-unit.test.ts`, `test/service-install.test.ts` ✓ (launchd plist generated and parsed on Linux; never bootstrapped on a Mac)
3. First-run setup (Podman check, first Provider, default Environment, optional Git identity) — `src/setup/{podman-check,service}.ts`, `GET /api/setup`, `#/setup` · `test/setup-api.test.ts`, `test/setup-browser.test.ts` — **gap**: the Git identity step links to `#/identities`, it does not create the identity inline
4. Token auth, localhost default, opt-in bind — `src/daemon/token.ts`, `--host`/`PAT_A_MAT_BIND` · `test/daemon.test.ts` ✓
5. Overview with status, progress, active Agents, cost, disk — `web/src/views/SessionsView.tsx` · `test/dashboard-lazy.test.ts`, `test/dashboard-usage.test.ts` ✓
6. Session page: task tree, Plans, statuses, reviews, no transcript — `web/src/views/{SessionView,TaskTree,PlanView,IssueSetView,SubagentTree}.tsx` · `test/dashboard-session.test.ts`, `test/dashboard-multi-task.test.ts` ✓
7. Agent transcript: windowed, paged by cursor, live — `web/src/views/TranscriptView.tsx`, `src/daemon/events.ts`, `src/transcripts/transcript.ts` · `test/transcript-paging.test.ts`, `test/dashboard-transcript-20k.test.ts`, `test/events-websocket.test.ts` ✓
8. One-shot opens straight to the transcript — `web/src/format.ts` `skipsSessionPage` · `test/dashboard.test.ts`, `test/dashboard-lazy.test.ts` ✓
9. Pause stops new model requests and slots — `src/sessions/gate.ts`, `POST /api/sessions/{id}/pause` · `test/session-control.test.ts`, `test/session-e2e.test.ts` ✓
10. Resume exactly where it stopped — `POST .../resume`, `Factory.resume` · `test/session-control.test.ts`, `test/dashboard-control.test.ts` ✓
11. Abort — `POST .../abort`, `Factory.abort` · `test/session-control.test.ts`, `test/session-e2e.test.ts` ✓
12. Resume after daemon restart / reboot — `Factory.recover`, `test/recovery.test.ts`, `test/planned-one-shot-recovery.test.ts`, `test/usage-recovery.test.ts` ✓
13. Message any Agent in the tree — `POST /api/sessions/{id}/agents/{slot}/messages` (nested keys), `#pendingHumanMessage` · `test/container-lifecycle.test.ts`, `test/mention-factory.test.ts`; Dashboard: `human-message-text` on the agent page ✓
14. Needs-you inbox — `Factory.inbox`, `GET /api/inbox`, `#/inbox` · `test/notifications-inbox-api.test.ts`, `test/dashboard-notifications.test.ts` ✓
15. Thin CLI (`launch`, `ls`, `pause`, `resume`, `abort`, `message`, `export`) — `src/cli/{spec,commands,client}.ts` · `test/cli.test.ts`, `test/cli-e2e.test.ts` ✓

**Providers and limits**

16. Providers from the pi-ai catalog with keys — `src/providers/{catalog,service}.ts`, `#/providers` · `test/providers-api.test.ts`, `test/dashboard-providers.test.ts` ✓ (43 catalog Providers; `google-ai-ultra` is left out because it needs an app-supplied Google client)
17. Custom OpenAI-compatible endpoints — `src/providers/service.ts`, `src/providers/discovery.ts` · `test/providers-api.test.ts` ✓
18. Model metadata discovered and editable — `PUT /api/providers/{id}/models/{model}`, `#/providers` · `test/providers-api.test.ts`, `test/dashboard-providers.test.ts` ✓
19. Concurrent-request cap per Provider, per-model overrides — `src/providers/limits.ts` `Semaphore`/`ProviderLimiter` · `test/provider-limits.test.ts`, `test/provider-limits-logic.test.ts` ✓
20. Optional request budget per time window — `src/providers/limits.ts` `RequestWindow`, `PUT /api/providers/{id}/limits` · `test/provider-limits.test.ts`, `test/providers-api.test.ts` ✓
21. Adaptive backoff on 429/usage limits + v1 outage retry — `src/providers/limits.ts` `classifyFailure`/`backoffDelay`/retry loop · `test/provider-limits-logic.test.ts`, `test/provider-limits.test.ts` ✓
22. Waiting Agents marked `queued` — `AgentStatus.queued`, `#agentHooks`, badge · `test/provider-limits.test.ts`, `test/dashboard-providers.test.ts` ✓

**Secrets, identities, notifications**

23. Named Secrets + per-Session grants — `src/secrets/service.ts`, `/api/secrets`, `Session.secrets` · `test/secrets-api.test.ts`, `test/secrets-e2e.test.ts`, `test/dashboard-secrets.test.ts` ✓
24. Clear warning when granting a Secret — `secrets-warning`, `launch-secrets-warning` · `test/dashboard-secrets.test.ts` ✓
25. Secret values removed from tool output before the LLM/transcript/UI — `src/secrets/redact.ts`, `containerWithSecretEnv`, `TranscriptWriter` redaction · `test/secrets-redact.test.ts`, `test/secrets-e2e.test.ts` ✓ (residual channels documented in api.md → Secrets)
26. GitHub bot identity (dedicated account + fine-grained token) — `GitIdentity`, `src/github/identity.ts`, `/api/git-identities`, `#/identities` · `test/git-identities-api.test.ts`, `test/dashboard-projects.test.ts` ✓
27. Git credential helper tied to the Session identity — `src/github/credential-helper.ts`, `gitIdentityEnv` · `test/github-e2e.test.ts`, `test/github-unit.test.ts` ✓
28. SMTP configured once (Gmail preset, app password as a Secret) — `src/notifications/mail.ts`, `SettingsService.smtp`, `#/settings` · `test/notifications-value.test.ts`, `test/notifications-e2e.test.ts`, `test/dashboard-notifications.test.ts` ✓
29. Recipients per Session, default the Operator's, pre-filled from the Project — `normalizeEmailRecipients`, `Project.recipients`, `launch-recipients` · `test/notifications-value.test.ts`, `test/projects-api.test.ts`, `test/dashboard-notifications.test.ts` ✓
30. Emails for final approval, blocked, PR ready, finished/failed, with summary and PR links — `src/notifications/service.ts`, `content.ts` `emailText` (summary + `prLinks` pull-request section) · `test/notifications-value.test.ts`, `test/notifications-e2e.test.ts` ✓
31. Browser notifications for the same events — `web/src/browser-notifications.ts` · `test/dashboard-notifications.test.ts` ✓

**Environments and skills**

32. Create/edit/delete Dockerfiles in the Dashboard, build with visible log — `src/environments/service.ts`, `/api/environments`, `#/environments` · `test/environments-api.test.ts`, `test/dashboard-environments.test.ts` ✓
33. Content-hash tags, rebuild on change or request — `dockerfileHash`/`builtHash`, `POST .../build {force}` · `test/environments-api.test.ts` ✓
34. Any bash+coreutils image works; harness helpers mounted — `src/environments/harness-helpers.ts`, `containerMounts` · `test/environments-session.test.ts`, `test/tools.test.ts` ✓
35. Agent-facing Environment description in the system prompt — `src/sessions/environment-prompt.ts` · `test/environments-session.test.ts`, `test/agent-definitions.test.ts` ✓
36. Cache paths per Environment — `src/sessions/caches.ts`, `isDerivedPath`, cache views · `test/environments-cache.test.ts`, `test/gitignore.test.ts` ✓
37. Nested rootless Podman per Environment, off by default — `nestedPodman`, `NESTED_PODMAN_ARGS`, `nestedPodmanConfigFile` · `test/nested-podman.test.ts` ✓
38. Skill library: install from skills.sh, add local, pin — `src/skills/service.ts`, `/api/skills`, `#/skills` · `test/skills-api.test.ts`, `test/skills-unit.test.ts`, `test/dashboard-skills.test.ts` ✓
39. Skills per Session or per Slot at launch — `LaunchSessionRequest.skills`, `SlotBinding.skills` · `test/skills-e2e.test.ts`, `test/slot-bindings-e2e.test.ts` ✓
40. Runtime `propose_skill_install` with reviewer approval — one-shot states `reviewer_skill_review`, `approve_skill_install`/`reject_skill_install` · `test/session-e2e.test.ts`, `test/workflow-engine.test.ts` — **gap**: only the one-shot Workflow has the skill-review state (planned-one-shot does not)

**Launching sessions**

41. Prompt or prompt file — `--prompt-file` (CLI), `launch-prompt-file` (Dashboard), `prompt` field · `test/cli-e2e.test.ts`, `test/dashboard-sources.test.ts` ✓
42. Sandbox from empty, clone (branch, identity), host path, uploaded archive — `src/sandbox/sources.ts`, `src/uploads.ts`, `POST /api/uploads`, `SandboxSourceSpec` · `test/sandbox-sources.test.ts`, `test/sandbox-sources-api.test.ts`, `test/dashboard-sources.test.ts` ✓
43. Host-path imports limited to Import roots — `validateImportRoots`, `settings.importRoots` · `test/sandbox-sources.test.ts`, `test/sandbox-sources-api.test.ts` ✓
44. GitHub issue as the Session prompt — `parseIssueReference`, `composeIssuePrompt`, `#fetchIssue` · `test/projects-api.test.ts`, `test/github-unit.test.ts`, `test/github-e2e.test.ts` ✓
45. Choose a Workflow and bind each Slot to an Agent definition — `LaunchSessionRequest.workflow`/`bindings`, `SlotBinding`, `#resolveBindings` · `test/slot-bindings-e2e.test.ts`, `test/dashboard-agents.test.ts`, `test/workflow-engine.test.ts` ✓
46. Per-Slot model and Tiers — `SlotBinding.model`, `Session.tiers`, `#childBindings` · `test/multi-task-tiers.test.ts`, `test/multi-task.test.ts` — **gap**: Tiers and per-Slot models are API-level; the Dashboard has per-Slot model fields but no Tier editor and the CLI has no `--tier`
47. Per-Slot Environment — `SlotBinding.environment`, `#childBindings` · `test/slot-bindings-e2e.test.ts`, `test/environments-session.test.ts` ✓
48. Advanced options with sensible defaults in a collapsed panel (tree limits, token budget, compaction strategy/model, timeouts, final-approval toggle) — `launch-advanced` (limits + budget), per-Slot compaction controls, `autoApproveFinal` in the API, `--auto-approve` in the CLI · `test/dashboard-limits.test.ts`, `test/dashboard-compaction.test.ts`, `test/cli-e2e.test.ts` — **gap**: the Dashboard's panel has limits and budget only; there is no final-approval toggle or per-Session timeout field there
49. Save launch configurations inside Projects — `Project` record (`src/projects/service.ts`, `/api/projects`, `#/projects`) holds one default set a launch inherits · `test/projects-api.test.ts`, `test/dashboard-projects.test.ts` ✓ (one saved configuration per Project, not several named presets)

**Agents and workflows**

50. Agent definitions (prompt, role, default skills, allowed tools, model, environment) editable in the Dashboard — `src/agents/definitions.ts` + `bundled.ts`, `#/agents` · `test/agent-definitions.test.ts`, `test/dashboard-agents.test.ts` ✓
51. Workflows in TypeScript with typed Slots and a declared state machine — `src/workflows/{types,engine,index}.ts` · `test/workflow-engine.test.ts`, `test/workflow-author-api.test.ts` ✓
52. One-shot Workflow — `src/workflows/one-shot.ts` · `test/session-e2e.test.ts`, `test/workflow-engine.test.ts` ✓
53. Planned one-shot Workflow — `src/workflows/planned-one-shot.ts`, `src/workflows/plan.ts` · `test/planned-one-shot.test.ts`, `test/planned-one-shot-e2e.test.ts`, `test/dashboard-planned.test.ts` ✓
54. Plan in chunks (`begin_plan`, `add_plan_tasks`, `submit_plan`) — same · `test/planned-one-shot.test.ts` ✓
55. Amendments with reviewer approval — `propose_plan_amendment`, `approve_amendment`/`reject_amendment`, `applyAmendment` · `test/planned-one-shot.test.ts`, `test/planned-one-shot-e2e.test.ts` ✓
56. Multi-task Workflow: read-only orchestrator proposes Subagents (one-shot, planned or multi-task, with a Tier) — `src/workflows/multi-task.ts` · `test/multi-task.test.ts`, `test/multi-task-e2e.test.ts`, `test/multi-task-tiers.test.ts` ✓
57. Propose several Subagents at once, in parallel, up to limits — `propose_subagent {subagents}`, `host.runSubagents`, `MAX_SUBAGENTS_PER_BATCH` · `test/parallel-subagents.test.ts`, `test/parallel-subagents-e2e.test.ts`, `test/tree-limits.test.ts` ✓
58. Option for the orchestrator to write through its own Overlay — `options.orchestratorWrites`, `overlayWhen` · `test/multi-task-e2e.test.ts`, `test/workflow-engine.test.ts` ✓
59. Every tree limit optional with defaults (6, 16, unlimited) — `src/sessions/limits.ts`, `DEFAULT_SESSION_LIMITS` · `test/tree-limits.test.ts`, `test/tree-limits-e2e.test.ts` ✓
60. Optional token budget pauses the Session and asks the Operator — `#checkTokenBudget`, `PUT /api/sessions/{id}/budget`, `PauseReason token_budget` · `test/tree-limits.test.ts`, `test/tree-limits-e2e.test.ts`, `test/dashboard-limits.test.ts` ✓
61. Handoffs are explicit control tools validated by the state machine, with a `Correction:` — `src/sessions/control-tools.ts`, `src/workflows/engine.ts` · `test/workflow-engine.test.ts`, `test/session-e2e.test.ts` ✓
62. Local Sessions end with Final approval, on by default, can be turned off — `awaiting_final_approval`, `autoApproveFinal`, `--auto-approve` · `test/session-e2e.test.ts`, `test/cli-e2e.test.ts` ✓ (API/CLI; not a Dashboard form control — see 48)

**Sandboxes, review, integration, disk**

63. One Sandbox per Session, a stack of immutable Layers — `src/sandbox/store.ts`, `src/sessions/manager.ts` · `test/sandbox-store.test.ts`, `test/session-e2e.test.ts` ✓
64. Own copy-on-write Overlay per worker — `openOverlay` + host `fuse-overlayfs` views (`src/sandbox/fuse.ts`) · `test/sandbox-store.test.ts`, `test/parallel-subagents-e2e.test.ts` ✓
65. Fresh Review view on the Checkpoint + persistent Notes per round — `openReviewView`, `openNotes` · `test/sandbox-store.test.ts`, `test/session-e2e.test.ts` ✓
66. Reviewer Notes deleted when the Subagent is accepted — `host.deleteNotes("reviewer")` · `test/session-e2e.test.ts`, `test/multi-task-e2e.test.ts` ✓
67. Fast-forward Integration of a finished worker when no path moved — `integrate`, `#applyPendingIntegrations` · `test/sandbox-store.test.ts`, `test/parallel-subagents.test.ts`, `test/multi-task-e2e.test.ts` ✓
68. Orchestrator receives both versions on overlap and can spawn an integration worker — Conflict report + `subagent-result` opening, bundled `integration-worker`, `Tier integration` · `test/multi-task-conflict.test.ts`, `test/multi-task-e2e.test.ts`, `test/multi-task-factory.test.ts` ✓
69. Cache paths and gitignored files excluded from Integration — `#integrationExclude`, `ignoreRulesOfLayers` (`src/sandbox/gitignore.ts`) · `test/gitignore.test.ts`, `test/environments-cache.test.ts`, `test/parallel-subagents.test.ts` ✓
70. Several repositories or none in one Sandbox — `src/sandbox/store.ts` (no repository assumption), `scanGitHazards` walks every repo · `test/sandbox-store.test.ts`, `test/retention.test.ts` ✓
71. Free space and usage per Session and per Layer, completed Sessions included — `src/storage/service.ts`, `GET /api/storage`, `#/` and Session page · `test/retention-api.test.ts`, `test/dashboard-retention.test.ts` ✓
72. Disk guard pauses all Sessions below a threshold (default 10 GB) — `storage` guard loop, `startDiskGuard`, `Settings.diskGuardFreeBytes` · `test/disk-guard.test.ts`, `test/disk-guard-e2e.test.ts` ✓ (GiB = 10 × 1024³, documented)
73. Archive (Layers, caches, scratch gone; records kept) — `Factory.archiveSession`, `POST .../archive` · `test/retention.test.ts`, `test/retention-api.test.ts`, `test/dashboard-retention.test.ts` ✓
74. Delete keeps a Tombstone (title, dates, cost, outcome, PR links) — `deleteSession`, `GET /api/tombstones`, `Tombstone` schema · `test/retention.test.ts`, `test/retention-api.test.ts` ✓
75. Purge removes everything — `purgeSession`, `POST .../purge` · `test/retention.test.ts`, `test/retention-api.test.ts` ✓
76. Warning about unpushed commits, local-only branches, stashes, uncommitted changes before archive or delete — `scanGitHazards`, `GET /api/sessions/{id}/hazards`, `src/sandbox/orphans.ts` hardening · `test/retention.test.ts`, `test/dashboard-retention.test.ts` ✓
77. Export the Sandbox as an archive download — `exportSession`, `GET /api/sessions/{id}/export`, `pat-a-mat export` · `test/sandbox-sources-api.test.ts`, `test/cli-e2e.test.ts`, `test/dashboard-sources.test.ts` ✓

**Tools, jobs, waiting**

78. `bash` runs each command fresh in a remembered working directory — `src/tools/generic.ts`, `bash` tool · `test/tools.test.ts`, `test/parallel-tools.test.ts` ✓
79. Several tool calls per turn run in parallel — `toolExecution: "parallel"`, `PiAgentRuntime` · `test/parallel-tools.test.ts`, `test/parallel-tools-e2e.test.ts` ✓
80. `bash {background: true}` + job status/output/kill — `src/jobs/*`, `src/tools/jobs.ts` · `test/jobs-unit.test.ts`, `test/jobs-e2e.test.ts` ✓
81. A completion message always arrives at the next turn boundary — `#pendingJobNotice`, `job-completed` purpose · `test/jobs-e2e.test.ts`, `test/wait-e2e.test.ts` ✓ (not at a phase opening or while paused — documented)
82. `wait(for, timeout?)` control tool — `src/sessions/wait.ts`, `src/sessions/bus.ts` · `test/wait-factory.test.ts`, `test/wait-e2e.test.ts`, `test/wait-container-e2e.test.ts` ✓
83. Waiting uses no tokens/slots; Container stops after the idle grace once no Job runs — `src/sessions/idle.ts`, `#hasLiveJobs` · `test/wait-container-e2e.test.ts`, `test/idle-monitor.test.ts`, `test/container-lifecycle.test.ts` ✓
84. Stopped Agents restart with their files intact — `ManagedContainer` / `PodmanContainer`, recovery keeps mounts · `test/wait-container-e2e.test.ts`, `test/container-lifecycle.test.ts`, `test/recovery.test.ts` ✓

**Context compaction**

85. Per-Slot strategy: truncation, threshold-summary, triage-walk, handoff-restart — `src/compaction/{registry,truncate,threshold-summary,triage-walk,handoff-restart}.ts`, `SlotBinding.compaction` · `test/compaction-truncation.test.ts`, `test/compaction-threshold-summary.test.ts`, `test/compaction-triage-walk.test.ts`, `test/compaction-handoff-restart.test.ts`, `test/compaction-e2e.test.ts` ✓
86. Separate compaction model on any Provider — `createCompactionProvider`, `#resolveCompaction` · `test/compaction-factory.test.ts`, `test/compaction-provider.test.ts` ✓
87. Triage walk gives the compaction model the whole session as a cached prefix, decisions per window — `src/compaction/triage-walk.ts` (`TRIAGE_WALK_PROMPT`, one byte-identical prefix + window question) · `test/compaction-triage-walk.test.ts`, `test/compaction-triage-walk-factory.test.ts` ✓ (the cache is advisory: nothing verifies a Provider's prompt cache)
88. Every compaction logged with token counts before/after and cost — `compactions` table, `GET /api/sessions/{id}/agents/{slot}/compactions`, Compaction panel, comparison harness · `test/compaction-factory.test.ts`, `test/dashboard-compaction.test.ts`, `test/compare-compaction.test.ts` ✓

**GitHub**

89. Projects (repo + defaults for environment, workflow, bindings, skills, secrets, identity, recipients, allowlist) — `src/projects/service.ts`, `/api/projects`, `#/projects` · `test/projects-api.test.ts`, `test/dashboard-projects.test.ts` ✓
90. Bundled `github` skill and repo rules — `src/skills/bundled/github/*.md`, `ensureBundledSkills`, auto-attach in `Factory.launch` · `test/github-unit.test.ts`, `test/github-e2e.test.ts` ✓
91. `watch` a PR or issue; wake on comments, reviews, CI, merge/close — `src/sessions/watch.ts`, `src/github/{watch,event-source}.ts`, `wait { for: ["github_*"] }` · `test/github-polling.test.ts`, `test/github-watch-factory.test.ts`, `test/github-watch-e2e.test.ts` ✓
92. A PR-bound Agent stays bound until merged or closed — `Binding.state`, `#onGitHubEvent`, wake texts · `test/github-watch-factory.test.ts`, `test/github-watch-e2e.test.ts` ✓
93. Only one Agent bound to a PR at a time — `bindings_resource` unique key, `409 already_bound` · `test/github-watch-factory.test.ts`, `test/epic-factory.test.ts` ✓
94. Allowlisted `@bot <workflow> "<instructions>"` on an issue starts a Session bound to it — `src/github/mention.ts`, `#handleMention`, `#startMentionSession` · `test/mention-parser.test.ts`, `test/mention-polling.test.ts`, `test/mention-factory.test.ts`, `test/mention-e2e.test.ts` ✓
95. A mention on an issue or PR that has an Agent is passed to it as a message — `#routeMentionToAgent`, `sendHumanMessage(..., {origin: "github"})` · `test/mention-factory.test.ts`, `test/mention-e2e.test.ts` ✓
96. Mentions from non-allowlisted users or non-Project repositories are never commands — `isAllowlisted`, `#mentionSources`, `replyToMentions` · `test/mention-factory.test.ts`, `test/mention-e2e.test.ts` ✓
97. Non-allowlisted comments reach Agents marked untrusted (reply or report only) — `githubWakeText`, `## Waiting` prompt section, bundled `github` skill · `test/github-watch-factory.test.ts`, `test/github-watch-e2e.test.ts`, `test/wait-factory.test.ts` ✓
98. Agents never merge into protected branches — no merge path in `src/` or the bundled skill; `--request-changes`/comment reviews only · `test/github-watch-e2e.test.ts`, `test/github-setup-guide.test.ts`, `docs/v2/github-setup.md` §5 ✓
99. Planner Workflow turns a goal into GitHub issues with dependencies under an epic label — `src/workflows/{planner,issue-set}.ts`, `Session.issueSet`, `IssueSetView` · `test/planner-workflow.test.ts`, `test/planner-factory.test.ts`, `test/planner-e2e.test.ts`, `test/dashboard-issue-set.test.ts` ✓
100. Launch a multi-task Session on an epic: one Subagent per issue, one PR each — `LaunchSessionRequest.epic`, `#readEpic`, `start_issues`, `src/workflows/epic-issue.ts`, `src/epic/graph.ts` · `test/epic-graph.test.ts`, `test/epic-issue-workflow.test.ts`, `test/epic-factory.test.ts`, `test/epic-e2e.test.ts` ✓
101. A dependent issue starts only after its blocker's PR is merged, from updated main — `start_issues` validation + `issueBranchOfPrompt`/`epic-issue` branch from `origin/main` · `test/epic-factory.test.ts`, `test/epic-e2e.test.ts` ✓
102. Agent PR reviews posted as comment or request-changes reviews — bundled skill recipes (`reviews.md`), guide §1 · `test/github-unit.test.ts`, `test/github-setup-guide.test.ts` ✓

**Cost and history**

103. Token usage (in, out, cache read, cache write) and estimated cost, rolled up per Agent, Session, Provider and UTC day — `src/usage/cost.ts`, `recordUsage`, `GET /api/usage`, `#/usage` · `test/usage-cost.test.ts`, `test/usage-e2e.test.ts`, `test/dashboard-usage.test.ts` ✓
104. Usage history survives deleting a Session — `usage_records` has no FK to `sessions`, Tombstone + usage kept on delete · `test/retention.test.ts`, `test/usage-cost.test.ts`, `test/retention-api.test.ts` ✓

**Implementation Decisions, briefly**

- **Codebase/runtime**: fresh v2 code, `v1/` frozen and runnable; v1's outage retry, grep (`src/tools/grep.ts`), malformed-JSON tool arguments (`src/tools/json-args.ts`), truncation heuristics, reviewer doctrine and faux-Provider end-to-end tests are ported; strict TypeScript run by Node, typebox schemas; pi-ai + pi-agent-core behind `AgentRuntime` (`src/runtime/pi-agent-runtime.ts`; the gate/compaction/handoff live in `streamFn` and `prepareRequest`, parallel tool execution on, state rehydrated from transcripts; message injection is the Factory's `AgentConversation.send`/`continue` seam). ✓
- **Process model**: one daemon runs every loop; API keys stay on the host (per-exec `--env` only); one Container per active Agent with `podman exec` per call; idle Containers stopped after the grace (default 600 s) and restarted with the same mounts; conversations durable (JSONL + resume + interrupted tool calls reported); `serve`, systemd/launchd, data directory env/flag, token auth, localhost default. ✓
- **Storage**: SQLite (schema 26) for state/usage/tombstones, Dockerfiles and Agent definitions as plain files, secrets in an owner-only file, transcripts as append-only JSONL. (Workflows are TypeScript code, per Out of Scope, not plain files; see deviations.) ✓
- **Daemon API**: typed REST plus one WebSocket per client with per-view subscriptions (four views: overview, session, transcript, inbox — ADR-0006), cursor-paged transcripts, the CLI on the same API. ✓
- **Frontend**: React + Vite, TanStack Virtual, three levels, one-shot skips the Session level. ✓
- **Container runtime / sandboxes**: Podman primary behind `ContainerRuntime` (no Docker backend yet); nested rootless Podman per Environment, off by default; the layered store with Overlays, Checkpoints, fresh Review views, Notes, fast-forward-only Integration, Cache paths and `.gitignore` exclusions, flatten at safe points, the ten interface methods, the four sources, the git hazard scan, macOS sandbox on the VM disk (unproven there). ✓
- **Environments / Providers / Agent definitions & Workflows / Tools / Compaction / GitHub / Notifications / Disk and retention**: implemented as their sections describe (ties, tiers, Subagents, limits and the token budget; generic tools + Jobs + `wait` + `watch` + skill proposals + redaction; four strategies with per-Slot selection, a compaction model on any Provider and a durable log; bot identity, polling `EventSource`, Projects, `@mention` commands, untrusted comments, Binding, reviews, running an epic, the bundled skill; five notification events and channels + recipients with PR links; storage, disk guard, retention, tombstones and usage history). ✓ with the deviations recorded above.

**Testing Decisions**

- **Seam 1** (real daemon + rootless Podman + faux Provider; fake GitHub API, fake `gh`, fake `EventSource`; fake mail transport and free-space probe) ✓; **Seam 2** (sandbox store directly) ✓; **Seam 3** (compaction strategies as pure transforms with `FauxCompactionModel`) ✓.
- **CI** runs all seams on Linux (`.github/workflows/ci.yml`: `npm ci`, typecheck, `npm test`, `cd v1 && npm ci && npm test`); **macOS seam 2 is not in CI and has never been run** — gap; the **manual smoke run** exists as `scripts/v2/smoke-run.mjs` + `docs/v2/smoke-test.md` but uses the faux Provider, not a real model — gap (open question 3).

**Out of Scope** — nothing from the list is built: no multi-machine/multi-user, Windows, v1 migration, subscription/OAuth logins, GitHub App or webhook intake, second-bot approvals, agents merging, stacked PRs, per-step human approvals, automatic content merging, per-Session disk quotas, persistent interactive shell, Dashboard-defined Workflows, per-Environment network restrictions, or the deferred Workflows (best-of-N, test-first adversary, research survey, issue triage).

- **34:** `@mention` commands — an allowlisted user's `@<bot> <workflow> "<instructions>"` on an unbound issue of a Project starts a Session bound to that issue, a mention on an issue or pull request that already has a bound Agent is passed to it as a message, and mentions from anyone else or on any other repository are never commands. **ADR added:** `docs/adr/0014-mention-commands-are-their-own-event-and-the-factory-decides.md` (a mention is its own event kind; where mentions come from; the Factory decides with ticket 31's one trust rule; the durable claim on the comment's id; replies opt-in per Project). ADR-0004, 0007, 0010 and 0013 are unchanged (polling, Workflows unaware of GitHub, the bus's mechanism, the one API client). Choices for review:
  - **A mention is a new event kind, not a Binding event.** `GitHubEvent` is a discriminated union: `BindingGitHubEvent` (ticket 31's six kinds, untouched) and `MentionGitHubEvent` (`kind: "mention"`, `id: mention:<comment id>`, `owner`, `repo`, `number`, `url`, `actor`, `body`, `at`, `commentId`, `resourceKind`). A mention on an unbound issue has no `bindingId`, `sessionId` or `agent`; filling those in with something invented would have been a lie, and the routing code would have had to special-case them anyway. Both fakes carry it (`mentionEvent(fields)`; the file fake needs no change), `#onGitHubEvent` narrows on `kind === "mention"` in its first line, and `githubWakeText` now takes a `BindingGitHubEvent`.
  - **How a mention on an *unbound* issue is seen at all: the notifications API, not a repository sweep.** Ticket 31's poller only polls Bindings. Ticket 34 adds a **mention sweep** after the Binding targets: one `MentionSource` per Project (its repository, the login of the Git identity it names — the handle — and that identity's token); for each identity token the poller reads the notifications API once (as before) and, for a notification whose subject is a resource of a Project's repository, reads that resource's **comments** — the issue's or pull request's conversation, and a pull request's **inline review comments** (GitHub's issue and review comments share one id space, so one cursor covers both) — and emits one `mention` event per comment naming the login, with `commentKind` (`issue` or `review`) so an inline review comment keeps its own identity (`review_comment:<id>`). GitHub notifies an account that is `@mentioned`, so the notifications API is what bounds the work; polling every open issue of every repository was rejected (cost grows with the repository). **What the first sweep of a resource skips is bounded by the sweep's own first cycle** (`#mentionSince`, the clock at the first `#pollMentions`, which runs on the daemon's first poll cycle) — **not** by "the first time we look at the resource": a comment written before that moment was there before the Factory looked for mentions and is not a mention, and a comment written since is one, **including the comment whose `@mention` produced the notification that brought the resource in** (the first mention on a fresh issue — the headline case). After the first sweep the cursor is the comment id, as for a Binding. **Consequences, stated plainly:** (a) a mention that GitHub does not notify the bot about is not seen by the polling source (a fake `EventSource` can of course deliver anything); (b) a mention written while the daemon was **down** is not a command after the restart — the notifications cursor is in memory (ticket 31's property too); a durable notification cursor is a follow-up. **Found by the advisor's review and fixed** (the first version seeded the whole of a resource's comments on its first sweep and so dropped the trigger mention): `test/mention-polling.test.ts` now asserts a first sweep delivers `mention:2002` (the command) and nothing older than the sweep's start (a new fixture, `issue-comments-mention-old.json`, holds a mention from the day before), and the e2e's `mention` events are unaffected (`mentionEvent` defaults `commentKind` to `issue`).
  - **The bot handle is the login of the Git identity the Project names** (`Project.identity`) — never some other stored identity — case-insensitive, written `@login`. A Project with **no identity** has no handle: nothing of its repository is polled for mentions and no mention there is ever a command. A comment that names another login, and the bot's own comment, are ignored **in silence** (no reply): a mention of somebody else may be a conversation between humans, and a bot answering it would be noise. A mention event that names the right repository but not the handle is ignored the same way (the Factory checks `mentionsBot` itself, so the fake and the poller are held to the same rule).
  - **The command grammar and quoting** (`src/github/mention.ts`, pure and unit-tested): `@<bot> <workflow> "<instructions>"`, read from the **first** mention of the bot in the comment; text before it and after the instructions is ignored. Instructions are double-quoted or single-quoted (`\"`, `\'`, `\\`, `\n`, `\t` are escapes; any other backslash is kept as written so a Windows path survives; the quoted text may span lines), or a **fenced block** of three or more backticks on their own line after the Workflow name, or the **rest of that one line** when there are no quotes (line breaks before the instructions are skipped, so `@bot one-shot\nAdd a test` is a command). Malformed — nothing after the mention, no Workflow name, no instructions, an unclosed quote or fence, an empty quote or fence — is refused with a reason and nothing is started. An unknown Workflow is `unknown-workflow` (reported before the instructions are read, so `@bot shenanigans` is still an unknown Workflow).
  - **Which refusals get a reply, and which cannot.** `Project.replyToMentions` (boolean, default **false**) is the only switch; it is a Project field, validated like the rest, stored as `projects.reply_to_mentions` (migration 26), on `Project`/`CreateProjectRequest`/`UpdateProjectRequest`, on `#/projects` as `project-reply-to-mentions`, and documented in `docs/v2/api.md` and `docs/v2/github-setup.md` §6.3. When it is on, one polite reply is posted for: a user **not on the Allowlist** (on a Project's repository), an **unknown Workflow**, a **malformed command**, a mention on an unbound **pull request**, a **finished Binding**, a **Session that is over**, and a **launch that was refused** (the reason, Secret values redacted). A mention on a repository that is **not a Project** is **never replied to**: there is no Project for that repository whose `replyToMentions` could ask for one — the setting cannot reach it — and that is asserted in the e2e with the setting on. A mention that does not name the handle, and the bot's own comment, are never replied to either. When the setting is off (the default) the Factory posts nothing on GitHub at all.
  - **A reply happens at most once per comment, durably.** The GitHub comment's id is claimed in `mention_commands` (`comment_id` primary key, `INSERT OR IGNORE`) **before** anything else happens, so the claim — not a timer or an in-memory set — is what makes a mention idempotent across a re-poll, a restart whose file `EventSource` replays the whole event file, and the two readers of a bound resource's comment. A reply that fails (GitHub 500, no token) is logged and not retried. The row also records what came of the mention (`started`, `routed`, `replied`, `refused`, `ignored`, `failed`), the Session it named, a sentence of detail and the reply's comment id. There is **no API route and no Dashboard page** for these rows (they are in the store and the daemon log; listed under "Deliberately not here yet" in `api.md`).
  - **A comment that names the bot has one delivery path, for both kinds of comment, keyed on the Project's handle.** `#onGitHubEvent` skips a `comment` **and** a `review_comment` Binding event whose body names the bot handle, and the mention event delivers it: the sweep reads a pull request's inline review comments as well as the conversation (`commentKind` `issue` | `review`), and `derivedCommentEvent` keeps the comment's own identity — an untrusted inline review comment's wake is keyed `review_comment:<id>` and `githubWakeText` words it as an inline review comment, exactly ticket 31's wake; an untrusted conversation comment's is `comment:<id>`. The **handle is the Project's identity login in both places** (`#mentionHandleOf`), not the Session's own identity login, so a Session launched with an `identity` that overrides its Project's identity neither gets a mention twice nor misses one. **Found by the advisor's review and fixed** (the first version skipped `review_comment` events too but only read issue comments in the sweep, so a mention in an inline review comment on a bound pull request was delivered by nobody — a regression of ticket 31): `test/mention-polling.test.ts` asserts the sweep reads `/pulls/<n>/comments` and emits `commentKind: "review"`, `test/mention-factory.test.ts` asserts an allowlisted inline-review mention is routed as a human message and an untrusted one is the `review_comment:<id>` untrusted wake, and a second test pins the Project-handle rule with a Session launched under another identity. **Risk accepted and recorded:** if the polling source ever misses a mention (GitHub did not notify the bot of a comment that names it), that comment is no longer delivered as a plain comment wake either.
  - **A mention on a bound issue or pull request is a human message (`origin: "github"`).** `sendHumanMessage(sessionId, binding.agent, text, { origin: "github" })`: it wakes a waiting Agent, reaches a working one at its next turn boundary, wakes one parked at Final approval, and honours the pause gate — the same seam the Operator's messages use. `human_messages` gained `origin` (`operator` | `github`, migration 26) and `HumanMessage` reveals it, because the heading of the message the Agent reads has to be honest: `## Message from the Operator` or `## Message from GitHub`. The routed text names the URL, the author, that the resource already has an Agent bound to it (so the mention is a message, not a second Session), that the author is on the Allowlist (a trusted message), and quotes the comment; when the comment also reads as a command for a Workflow it says so and that the text is the Agent's to act on. The transcript entry keeps `source: "operator"` and `purpose: "human"` with the `humanMessageId` (the human-message channel).
  - **A mention on an epic's issue reaches the epic's issue worker.** `getBindingByResource(host, owner, repo, "issue", number)` → `binding.agent` (`sa-N.worker`, a nested key) → `sendHumanMessage` accepts it. Nothing special was needed; it is covered in `test/mention-factory.test.ts` with an Agent row + a Binding for `sa-1.worker`.
  - **A terminal or archived Session, and a finished Binding, refuse the message out loud.** A Binding whose state is `merged`/`closed` is checked first, then the Session (archived or terminal), then the Agent row; each refusal is logged with the reason, recorded as `refused` (or `replied` when the Project asks for replies, with a reply saying there is nobody left to pass a message to and how to start new work), and **never** starts a second Session. A message that cannot be passed for any other reason (`sendHumanMessage`'s own `409 invalid_state` — the Session turned terminal between the read and the send) is refused the same way.
  - **Starting a Session: through `Factory.launch`, and bound to the issue.** The command's launch is `launch({ project, workflow, prompt: instructions })` — so the Project's defaults (model, Environment, Workflow bindings, skills, Secrets including the identity's tokenSecret, recipients, limits, token budget, tree limits, the disk guard), the Workflow's own validation and the clone of the Project's repository with the identity's credentials are all applied by the one place that resolves them. `prompt` is the instructions **exactly** (no header added). `autoApproveFinal` is **false**: Final approval stays the Operator's. Attribution is the Session's `project`/`identity`; the daemon log line names the comment, the repository and the Session (`github mention mention:<id> on <repo>#<n> by @<actor>: started Session <id> (<workflow>) bound to <url> as the <agent> (Binding <bindingId>)`), and `mention_commands.session_id` holds the Session. The Session's Binding is made with `Factory.createBinding(sessionId, agent, { github: "issue", ref: <issue url> })` — the same path `watch` and `POST /api/bindings` use, so `GET /api/bindings` lists it, `getBindingByResource` returns it and `bindings_resource` still holds. **The Agent key is the Workflow's first Slot** (`workflow.slots[0].id`): `worker` for `one-shot`, `planned-one-shot` and `epic-issue`; `orchestrator` for `multi-task`; `planner` for `planner`. A launch that is refused leaves **no Session, no Binding, no Sandbox** (it is `Factory.launch`'s own `400`), is logged and recorded `failed`, and gets the polite reply when the Project asks for replies. A Session that **launches** but whose Binding cannot be made is **aborted** (`abort(sessionId)`) rather than left running unattached — recorded `failed` and replied to.
  - **Two mentions of one unbound issue cannot start two Sessions.** The first mention holds the issue (`#mentionLaunches`, added synchronously before the launch's first `await` — the mention handler runs synchronously up to it); a second mention of the same issue arriving meanwhile is logged `a Session is already being started for …` and recorded `ignored`, with no reply. The store's unique `bindings_resource` is the durable backstop across a restart and two Sessions. Tested with two comments delivered back to back, the same comment twice, and a third comment after the Binding exists (routed, no new Session).
  - **Which repository a Project is for** (`repoSlugOf`): `parseGitHubRepo(project.repo.url)` for a github.com URL, else the **last two segments** of the URL's path (or of a local path): `<owner>/<repo>`. A **deviation from the obvious reading** ("match `Project.repo.url` via `parseGitHubRepo` only") and the reason: the Project's repository is what a mention-started Session **clones**, and a test cannot clone a github.com URL without contacting GitHub — the local HTTP remote `http://<hostIp>:<port>/example/project.git` names the same `example/project` by its last two segments. In production a Project's `repo.url` is a GitHub URL and the rule is `parseGitHubRepo`; a self-hosted mirror matches too. Two Projects naming one repository make a mention there **ambiguous** → not a command, logged.
  - **The poller's own tests** replay recorded API responses (`test/mention-polling.test.ts` with new fixtures `notifications-mention-issue.json`, `notifications-mention-pull.json`, `notifications-other-repo.json`, `issue-comments-mention-issue.json`, `issue-comments-mention-second.json`, `issue-comments-mention-pull.json` in `test/fixtures/github/`). The loopback fake GitHub API in `test/helpers/github.ts` was extended (not a second fake) to accept and record `POST /repos/<o>/<r>/issues/<n>/comments` (`FakeGitHub.comments`, `FakeGitHubRequest.body`), answering with the comment GitHub would answer with.
  - **Schema/migration:** `SCHEMA_VERSION` **26** (migration 26: `projects.reply_to_mentions`, `human_messages.origin`, `mention_commands` + its `session_id` index). Pins adapted additively: `test/usage-cost.test.ts` and `test/jobs-unit.test.ts` (`SCHEMA_VERSION` 26, with the reason). No new error codes, no new routes, no new CLI flag; `HumanMessage.origin` and `Project.replyToMentions` are new required fields of two API shapes (`web/src/api.ts` grew both; no test deep-equalled them).
  - **Docs:** `docs/v2/api.md` gained a "`@mention` commands (ticket 34)" section (the handle, the grammar, the table of what a mention comes to, the reply table, the durable claim, the event shape and the sweep, schema/store/Dashboard/tests), the `replyToMentions` field in the Projects example and notes, `origin` in the human-message section, and the "Deliberately not here yet" list (no mentions API/page; no command on a pull request). `docs/v2/github-setup.md` gained §6.3 (commands, replies, durability), the Project field-table row and page row, the Allowlist section's "command gate" bullet, §1's five-things list, §9's gaps and §8's test list; `test/github-setup-guide.test.ts` passes unchanged (the field table equals `Project`'s property set again).

- **33:** Running an epic — the multi-task Workflow launched on an `epic` label reads the epic's issues and their dependency graph, runs one `epic-issue` Subagent per issue (each bound to its issue, one pull request, bound until the human merges or closes it), starts independent issues in parallel, and starts a dependent issue only after its blocker's pull request is merged, from the updated main. Nothing ever merges automatically. **No new ADR and no ADR amended:** ADR-0004's "agents never merge" is the point of the ticket and is unchanged; ADR-0007/0008 (Workflows are code, Subagents and Tiers) and ADR-0010 (the bus gains kinds, no new mechanism) are untouched; ticket 31's "one Binding per Agent" was documented prose, not an ADR — the decision below widens it. Choices for review:
  - **The launch surface is one validated field: `LaunchSessionRequest.epic`** — the epic's slug (`m3-github`) or its whole label (`epic/m3-github`) — rather than an extension of `options` (which are boolean switches a Workflow declares; the epic is a value, validated at launch by the Factory, not by the Workflow). It needs `workflow: "multi-task"`, a Project whose `repo.url` is a GitHub URL (owner/repo are read from it) and a Git identity with a token; the epic graph is read **before** anything is created and stored on `Session.epic` (`sessions.epic`, **SCHEMA_VERSION 25**). Refusals, each with nothing created: `400 invalid_request` (malformed epic, another Workflow, no Project or no GitHub repository URL), `400 identity_required`, `400 epic_not_found` (the label names no open issue), `502 github_api_error`. Documented in `api.md` with the codes; refused-at-launch tested twice (`epic-factory`, `cli-e2e`). The Dashboard has no epic field (a gap, listed in `api.md`'s "Deliberately not here yet"); the CLI has `--epic`.
  - **How the orchestrator learns the graph: the Factory reads it, not the orchestrator.** `GitHubApiClient.listIssues(owner, repo, { labels: ["epic/<slug>"], state: "open", token })` then `listBlockedBy(owner, repo, number, { token })` per issue — two new methods on ticket 30's client, extended into the one loopback fake (`startFakeGitHub`: the issues list, `…/dependencies/blocked_by`, `FakeIssue.blockedBy`; its issues list answers the repository's pull requests too, as GitHub does, and the client leaves them out). The graph is the durable `Session.epic`, so a restart replays it without asking GitHub again. What the graph means is decided once in `src/epic/graph.ts`: a **closed** blocker is satisfied (dropped); an open blocker of the epic is a dependency (`blockedBy`); an open blocker **outside** the epic is listed in `externalBlockers` (the issue can never start); a **cycle** — or an issue that waits on one — is `inCycle` (it can never start). None of those is a launch failure: the run reports them.
  - **Who waits, and how the merge is heard — the Binding/event tension confronted, not worked around.** Ticket 31's poller only ever emits events for a **Binding's own** resource, so an issue-bound Agent could not be woken by a *blocker* pull request's `merged` event. The mechanism is: **the blocker's own worker holds the pull request Binding** (it opened the pull request and `watch`ed it), so the `merged` event reaches the very Agent that opened it; that worker calls `finish_issue` and **its Subagent completes**; the orchestrator has been sleeping in `wait { "for": ["child_finished"] }` and is woken by that Subagent's outcome, and only then may it `start_issues` the dependent issue. So the blocker's worker waits with `wait { for: ["github_state"] }` for its own pull request's `merged` event and the orchestrator waits with `wait { for: ["child_finished"] }` for that Subagent — both real `wait`s, no tokens, no Provider slot, no polling. **This needed a change to ticket 31's rule: one Binding per Agent became one Binding per kind per Agent** (`bindings_agent` is now `(session_id, agent, kind)`; `bindings_resource` is unchanged, so "a second Binding to the same pull request is rejected" is still true and still tested). An epic's issue worker holds its **issue** Binding (created by the Factory when the Subagent starts, through the same `#bindResource` path `watch` uses) and its **pull request** Binding (created by its own `watch`). `getBindingForAgent(sessionId, agent, kind)` replaced the 2-argument form. Note for the human: GLOSSARY's Binding says "the single pull request or issue it is responsible for"; an issue worker is responsible for its issue and its pull request — the wording may want a tweak (not changed here).
  - **One Subagent per issue, started with a new control tool `start_issues { issues, wait? }`** on the multi-task orchestrator's `orchestrator_working` state (legal beside `propose_subagent` and `submit_result` in every multi-task Session; refused as a `Correction:` outside an epic run, since a Workflow's tool list is static). The Factory's `host.epic.validateStart(params)` refuses, with a `Correction:` and nothing created: an issue that is not an open issue of the epic; an issue that **already has a Subagent** (its issue Binding names one — the Binding is the durable record of which worker owns which issue, so the rule holds across a restart without a second column); an issue in a cycle or blocked from outside the epic; and an issue whose blocker's pull request is **not merged** — `open` ("the human merges pull requests — the Factory never does; wait for the blocker's Subagent"), `closed` (closed without merging: none of its work is on main, report it), or no pull request yet. Tree limits and the child's bindings go through ticket 21/22's `validateSubagentProposals` as for any proposal. `wait: false` starts the issues in the background, **one background batch per issue** — ticket 25's batch delivers its outcomes together when the whole batch is over, and an epic must go on the moment one blocker is merged.
  - **The child Workflow is a new built-in, `epic-issue`**: `issue_working` (the worker implements on branch `issue/<n>` and submits) → `issue_reviewing` (the reviewer's fresh Review view of the worker's Checkpoint) → `issue_pull_request` (push, `gh pr create`, `watch`, `wait`, `finish_issue`). `finish_issue` is **refused by the Factory while the pull request's Binding is `open` or missing** (`host.epic.bindingOf("worker", "pr")`), so nothing starts a dependent issue on an unmerged main. Three new Session/Subagent statuses (`issue_working`, `issue_reviewing`, `issue_pull_request`) and two transcript purposes (`issue-task`, `issue-pull-request`). The Workflow has **no** `propose_skill_install` round and never calls `host.integrate`. It is also launchable on its own for a single issue (one issue → one pull request), and appears in `GET /api/workflows`, the Dashboard's Workflow select and `WORKFLOW_NAMES`.
  - **Issue Subagents do not integrate their Checkpoints into the Session's Sandbox** (so a Subagent's `integration` is `none`). The pull request is the deliverable, not a Sandbox Layer. Integrating them would Conflict between parallel issue workers on the Sandbox's **`.git` bookkeeping files** (`.git/index`, `.git/logs/HEAD`, `.git/HEAD`, `.git/COMMIT_EDITMSG` differ between two workers and are not `.gitignore`-matched), which has nothing to do with their work. So ticket 21's fast-forward Integration still applies inside the Session (the orchestrator's own Overlay with `orchestratorWrites`, `propose_subagent` children), but an epic's issue worker delivers through GitHub. Rejected: excluding `.git` from Integration for every Workflow (it would change ticket 21's documented exclusion rule and leave the Session Sandbox's git state stale for every Workflow). Consequence: a completed epic child is replayed once on every recovery by `#runOneSubagent`'s `integrationLost` path (no model call).
  - **Where the branch is cut: inside the Subagent's own Container, as its first step** (`git fetch origin && git checkout -B issue/<n> origin/main`), not by the Factory at spawn. The credential helper lives there, and the Factory must not run git against Sandbox content on the host (ticket 14's hardening rule). Because a blocked issue's Subagent is not started until its blocker's pull request was merged, its `git fetch origin` sees the merged main. The issue's brief names the command, the branch, the pull request and the never-merge rule; the bundle's `github` skill gained `running-an-epic.md` with the same recipe. Proven in the e2e with `git merge-base --is-ancestor` on the bare repository: A's merged commit is an ancestor of `issue/2`, the merge commit is, and C's unmerged commit is not.
  - **The epic's completion rule.** The orchestrator calls `submit_result` when it judges the epic done — the opening expects that once every issue has a finished Subagent — and the Session's reviewer accepts the overall result as usual. The pull requests are the human's: a Session may complete (or be aborted) with pull requests still open. A Session whose orchestrator submits while an issue worker still waits for its merge completes and **stops the waiting background Subagents with it**; their records keep the state they were in (e.g. `issue_pull_request`) and their pull requests and Bindings stay open for the human (a terminal Session is never woken again — ticket 25's behaviour, now asserted in `epic-factory`). The e2e ends **live** (`orchestrator_working`, B's and C's workers waiting with their pull requests open) and the test then aborts the Session, asserting the pull requests and Bindings are left as they were.
  - **Nothing merges automatically**, asserted from evidence and from the code path: `GitHubApiClient` has no merge method; no file under `src/` calls a merge endpoint or `gh pr merge`; a `merged` Binding state is set only by `#onGitHubEvent`; the Agents' briefs, the epic's opening and the bundled skill say the human merges; and the e2e asserts the fake GitHub API saw nothing but `GET`, no `gh` invocation of any Agent merged anything, and the bare repository's `main` moved exactly once — by the test's own "human merge" of A.
  - **Test-fixture behaviour of the fake `gh`:** `pr create` numbers the pull request from the digits its `--head` branch ends in (`issue/7` → `…/pull/7`, `feature/t30` → `…/pull/1`) in `example/repo`, because three issue workers sit in three Containers with three separate `.gh-invocations` recordings and cannot share a counter; the host reads the number back from the recording's `OUT` line. The e2e plants the epic's issues in `example/repo` so the issue and pull request URLs agree.
  - **Fixture adaptations (honest, additive, no assertion weakened):** `test/usage-cost.test.ts` + `test/jobs-unit.test.ts` (`SCHEMA_VERSION` 25), `test/events-hub.test.ts` (`sessionOf` gained `epic: null`), `test/github-unit.test.ts` (the bundled skill folder grew `running-an-epic.md`; the fake `gh`'s `pr create` numbering), `test/github-watch-factory.test.ts` (the one-Binding-per-Agent test became one-Binding-per-kind, with a second issue in the harness: the old rule's "an issue instead is refused" is now "a second issue is refused"), `test/agent-definitions.test.ts` (`GET /api/workflows` gained `epic-issue`), `test/cli.test.ts` (`WORKFLOW_NAMES` gained `epic-issue`; `--epic` needs a value), `test/cli-e2e.test.ts` (`--epic` reaches the daemon: `invalid_request` on one-shot), `test/dashboard-planned.test.ts` (the Workflow select lists `epic-issue`), `test/multi-task.test.ts` (the orchestrator's legal tools gained `start_issues`), and the fake `WorkflowHost`s in seven test files gained a null `epic` host.
  - **Not covered (stated plainly):** nothing contacts real GitHub (the graph comes only from the loopback fake; the `blocked_by` reads are pinned to the recorded shape the fake serves, and the polling `EventSource`'s own tests are ticket 31's); the epic's graph is read once at launch and not re-read, so a blocker merged outside the run leaves its dependent issue refused for this Session's life; there is no Dashboard launch field or epic panel; a `@mention` on an epic's issue does not reach its worker yet (ticket 34's ground: an issue Binding names the worker Agent).

- **32:** the planner Workflow — a planner and a reviewer turn a goal into a set of GitHub issues (an epic label, native blocked-by edges, tracer-bullet slices with acceptance criteria), and nothing is created before the reviewer approves the set. **No new ADR:** ADR-0007's engine rules, ADR-0008's Workflows-are-code and ADR-0013's API-client seam are unchanged; the Factory does not call GitHub at all here (the planner does, with `gh`). Choices for review:
  - **The issues are created by the planner Agent inside its Container with `gh`**, not by the Factory through `GitHubApiClient`. The ticket's acceptance criterion names "the fake `gh`", so that is the path: the `gh` commands are the ones a real planner runs, and the test's proof is the fake `gh`'s recording (argv, `GH_TOKEN set`, cwd, `OUT` what it printed, `IN` the body it read from stdin), not the Agent's prose. The Factory never calls the GitHub REST API for this — the e2e asserts the loopback fake API's request log is **empty**. The exact recipe lives in the `planner_creating` opening message (`issueCreationMessage`) and in the bundled `github` skill's new `issue-sets.md`. **The Factory cannot verify what `gh` did**: it trusts the numbers `issues_created` reports. Stated as a limitation.
  - **How a blocker's issue id is obtained.** `gh issue create` has no `--json`, so it prints the new issue's **URL**; its last path segment is the issue's **number**. The dependencies API wants the blocker's global **issue id**, so the recipe is: `gh issue create` → `number=${url##*/}` → `gh api "repos/$repo/issues/$blocker_number" --jq .id` → `gh api "repos/$repo/issues/$number/dependencies/blocked_by" -X POST -F issue_id="$blocker"`. That is why the issues must be created in **dependency order** (every blocker before the issues it blocks, independent issues in the order the planner added them — `dependencyOrder`). The fake `gh` answers deterministically: issues numbered from 1 (a counter beside the recording), `--jq .id` = `100000 + number`, and `gh repo view` = `example/project`.
  - **The label scheme:** every issue of a set carries `epic` (it is part of an epic) **and** `epic/<epic>` (which epic: the `epic` argument of `begin_issue_set`, a lowercase slug `^[a-z0-9][a-z0-9-]{0,31}$`), plus the labels the planner gave that issue. The epic labels are the Workflow's: an issue's own `labels` never replace them. The labels are made sure of once (`gh label create … --force`) before the first issue is created.
  - **The issue set lives on the Session** (`Session.issueSet`, `sessions.issue_set`, `SCHEMA_VERSION` **24**, migration 24) through a new Workflow effect `host.saveIssueSet(issueSet)` — the `savePlan` pattern of ticket 19. Shape: `{version, status, epic, title, summary, issues:[{id, title, description, acceptanceCriteria, labels, dependsOn, created: {number}|null}]}`; `status` is `draft | in_review | changes_requested | approved | created`. A Subagent running the planner Workflow has no Session row of its own, so its set stays in the run's data (logged, not stored).
  - **The approval names the version it approves** (`approve_issue_set { version, feedback }`; an approval of any other version is a `Correction:`), and a changes round leaves the set `changes_requested`. Nothing is created until a set is `approved` at the version the reviewer named: the creation state is only reachable through that approval, and its `issues_created` validate refuses a set that is not approved. `begin_issue_set` **starts the set over** (a new version, as the planned one-shot's `begin_plan` does); there is no per-issue edit tool — after a changes round the planner re-adds the issues, which is cheap because one `add_issues` call carries a whole chunk. Rejected: an amendment workflow like ticket 19's (issue sets are one GitHub artefact; a restart is simpler and the reviewer always re-reads the whole set).
  - **Control tools:** planner `begin_issue_set`, `add_issues`, `submit_issue_set`, `issues_created`; reviewer `approve_issue_set`, `request_issue_changes` (marked `reviewRejection: true`, so a Session's `maxReviewRejections` caps it and `MAX_ISSUE_ROUNDS` = 25 applies only when no limit is set — ticket 22's rule). `issues_created { issues: [{id, number}], note? }` must name **every** issue of the approved set exactly once with a positive whole number. Session statuses `planner_planning`, `reviewer_issue_review`, `planner_creating`; transcript purposes `issues`, `issue-review`, `issue-creation`.
  - **The planner needs a Git identity, and its launch says so:** `400 identity_required` before anything exists (the identity gives `GH_TOKEN` on every exec and the bundled `github` skill, exactly as in ticket 30). Without it `gh` would simply fail in the last phase, which is a bad failure mode for a Session that cannot work at all.
  - **The bundled `planner` definition now allows `bash`** beside its read tools, because `gh` is how the issues are created; the doc is rewritten to say so ("/sandbox is a read-only view … nothing you do can change it"). Its Slot is `read-only` **by construction** (`SlotSpec.overlay`), so every phase mounts a throw-away read-only view and nothing the planner runs can change the repository it reads — the multi-task orchestrator's construction. The reviewer reads the set (text) in a throw-away `scratch` view. **An existing data directory keeps the old `planner.md`** (definitions are seeded only when missing, unlike the bundled skill which refreshes by content hash): `POST /api/agent-definitions/planner/reset` restores the bundled one. Recorded for the human because it is the first time a bundled definition's `allowedTools` changed.
  - **How the goal and the repository reach the planner:** the goal is the Session's `prompt` (the opening message quotes it), and the repository is the Session's Sandbox — the Project's repo clone (ticket 30's clone, authenticated or not), which the planner reads in its read-only view. The recipe finds the repository with `gh repo view --json nameWithOwner --jq .nameWithOwner` from the Sandbox checkout, so no new Session field was needed. The e2e asserts the planner's tool output carries the clone's `origin` URL and the repository's README.
  - **Limits of the issue set:** at most **20** issues (the planned one-shot's bound); at least one acceptance criterion per issue (≤ 20, each ≤ 300 characters); title ≤ 200, description ≤ 4000; up to 10 labels of its own per issue (GitHub-label characters, ≤ 50). Every rule is the state's `validate`, so a refusal is a `Correction:` and changes nothing at all — including a duplicate id, an unknown `dependsOn`, a self-dependency, a cycle (direct or indirect, inside a chunk or across the chunk and the set) and the size bound. Cycles are refused because a set must always be creatable in dependency order.
  - **No new Dashboard page.** The Session page gained an **Issue set** section (the Plan section's sibling); the launch form lists the Workflow with no other change. `test/dashboard-issue-set.test.ts` is a seeded (no Container) browser test.
  - **Fixture adaptations (honest, additive, no assertion weakened):** `test/usage-cost.test.ts` + `test/jobs-unit.test.ts` (`SCHEMA_VERSION` 24), `test/agent-definitions.test.ts` (`GET /api/workflows` gained the planner entry; the bundled planner allows `bash`), `test/cli.test.ts` (`WORKFLOW_NAMES`), `test/github-unit.test.ts` (the bundled skill folder grew `issue-sets.md`; the fake `gh`'s new answers), `test/dashboard-planned.test.ts` (the Workflow select lists `planner`), `test/events-hub.test.ts` (`sessionOf` gained `issueSet: null`), and six test files' fake `WorkflowHost`s gained `saveIssueSet: async () => {}`.
  - **Not covered (stated plainly):** nothing contacts real GitHub — the `gh` commands are only ever the fake scripted `gh`, so the recipe is proven as a *command sequence* (argv, order, ids) and not against the real API; the Factory does not verify the created issues; a crash in the middle of the creation phase replays by **continuing the planner's conversation** (its `gh` calls and their results are in the transcript), so whatever `gh` did before the crash stands and is not re-checked — a planner that was killed between an `issue create` and its `issues_created` leaves the issues on GitHub and the Session resumes in `planner_creating`; the reviewer's `approve_issue_set` cannot be "rejected by the Factory" for a set it never read (it names the version, nothing more).

- **31:** Watching GitHub and Binding — the `EventSource` seam with a polling implementation (default 60 s, adapting to rate-limit headers), `watch`, the Binding, the untrusted-comment rule and the "PR ready for review" notification. **No new ADR:** ADR-0004 already fixes polling and "agents never merge", ADR-0010 says the bus gains kinds and the publisher without a new mechanism, and ADR-0013 makes the API client the one seam. Choices for review:
  - **`watch` is a Control tool that does not end the turn.** The binder gained a third flag (`subscribe: true`) beside `sleep` and `alwaysLegal`: the tool is legal in every state for every Role, must be the only tool call in its turn, hands nothing over, changes nothing of the Workflow's state, and **the Agent gets the result back and goes on** (normally with `wait`). The ticket-25 note suggested `sleep: false` (a handoff); a handoff would have made the Workflow's `transition` see a tool every Workflow would then have to ignore, and a sleep would have put the Agent to wait before it said what for. `prepareSubscribe` is the Factory's own handler (like `prepareSleep`); it may be async because `watch` reads the resource through the GitHub API. No Workflow declares `watch`, and no Workflow's state sees it.
  - **The poller asks the notifications API first, then reads the resource** (`getPull`/`getIssue`, `listIssueEvents`, `listIssueComments`, `listReviewComments` + `listReviews` + `listCheckRuns` for a pull request only). "notifications and events APIs" of the SPEC is read as: notifications gate the per-resource reads (a quiet repository costs one request per cycle), and the **events** API is the source for `merged`/`closed` (its event carries the time), with the resource's own `state`/`merged` as the backstop for a timeline that does not name it. A pull request is read when **any** notification from its repository arrived, because CI notifications arrive under the check suite's own URL. **The first cycle of a Binding only seeds its cursors** and emits nothing, so a Binding never wakes its Agent for what was already on the pull request.
  - **Rate limits.** A 403/429 that is a rate limit backs off — `retry-after`, else `x-ratelimit-reset` + 1 s, else 60 s — and nothing is lost (the next cycle polls from the same cursors); a 403 that is not a rate limit is logged and the next cycle runs at the interval. A window with a tenth or less of its budget left **stretches the interval** to `max(interval, time until reset / requests left)`. The clock, the sleep and the one-cycle `pollOnce` are injectable, which is how the tests replay recorded responses with no real time and no network. The 60 s default is not a setting (no `Settings` key) — the ticket names no configuration surface for it.
  - **A Binding's unique key covers issues as well as pull requests** — `(host, owner, repo, kind, number)` — because GLOSSARY defines a Binding as the link to "the single pull request **or issue**", while the ticket says "at most one Agent per PR". So at most one Agent per pull request **and** per issue, across every Session; `(sessionId, agent)` is unique too (one Binding per Agent). The rows cascade with their Session, so deleting a Session frees its pull request; an archive keeps them. `POST /api/bindings` exists so the rule has an API error code (`409 already_bound`, and `409 agent_already_bound` for an Agent that holds another Binding); the `watch` tool refuses the same cases as a `Correction:` (no error code in a tool result).
  - **"The Agent finishes when the pull request is merged or closed" is a wake, not a forced status.** The event sets the Binding `merged`/`closed` with `finishedAt` and wakes the bound Agent with a message that the Binding is finished and that it must submit its result now; the Agent's result and the Session's status then follow its Workflow's gates as always (a merged pull request does not skip the reviewer or Final approval, and the Factory does not force a terminal status behind a Workflow's back). An Agent that ignores the message is not killed — it has nothing more to wait for. Rejected: ending the Session in `completed` on a merge (it would leave Checkpoints unintegrated, bypass the reviewer, and surprise a Workflow with states of its own), and a "Binding finished" Workflow state (Workflows stay unaware of GitHub).
  - **The wake is a durable `wait_wakes` row plus a bus event, not a notice keyed by a Job-like row.** Every GitHub event creates its wake row when it arrives (keyed by the Agent and the event's own id, so it can never be delivered twice) and publishes under a `wait` kind (`github_comment`, `github_review`, `github_ci`, `github_state`). A comment that arrives mid-turn is therefore not lost: it is delivered at the next turn boundary. The bot's own comments (the Session identity's login) are ignored. Rejected: one kind for everything (an Agent could not choose to ignore CI noise or comment chatter).
  - **The trust rule is the Factory's**, from the Session's **Project's Allowlist** (case-insensitive; an empty Allowlist or no Project trusts nobody, so every comment is untrusted). The poller never decides trust. An untrusted comment is marked in the wake's first line (`— UNTRUSTED`), fenced (`--- begin untrusted comment (author: X) ---`), and told what it may do ("only reply to it or report it") and what it must not; the same rule is in the `## Waiting` system-prompt section and in the bundled `github` skill's new `watching.md` recipe. Bodies are quoted up to 4 000 characters and pass the Secret redactor. Comments are never dropped.
  - **`pr_ready` is raised when the Watch/Binding observes the pull request open and not a draft** — at the `watch` call, and again (deduplicated) on any later poll that sees it so (`PollingEventSourceOptions.observe`). Dedupe key `pr_ready:<sessionId>:<pull request number>`. **A draft that later becomes ready is not re-observed on an existing Binding** — the `observe` callback is the seam for it, and it is recorded under "Deliberately not here yet".
  - **`prLinks` (ticket 14/15's placeholders) are filled**: `NotificationService.raise` puts the Session's pull request Bindings into the `NotificationSubject` (`prLinks`), the email body gained a **Pull requests** section (also for `session_finished`, which the SPEC's story 30 asks for), `pr_ready`'s message names the pull request, and `deleteSession` writes the URLs to the Tombstone's `prLinks`. `pr_ready` joined `BROWSER_NOTIFIED_KINDS`.
  - **The fake `EventSource` has an out-of-process shape**: `PAT_A_MAT_EVENT_SOURCE=fake:<path>` reads events from a JSONL file, the same shape as `PAT_A_MAT_MAIL_TRANSPORT=jsonl:<path>` and equally test-only (no setting, no route; `test/helpers/daemon.ts` `baseEnv()` deletes it). It exists because an **in-process** daemon cannot clone from a git HTTP server in the same test process (`src/sandbox/sources.ts` clones with `spawnSync`, which blocks the test's event loop) — the e2e needs a spawned daemon, and a spawned daemon needs a way for the test to push events. In-process tests use `FactoryOptions.eventSource: new FakeEventSource()`.
  - **No new live event kind and no Dashboard page**: `GET /api/bindings` is the read, the `Session` shape did not grow (so no fixture churn), and no `github.*` event is published on the WebSocket.
  - **`SCHEMA_VERSION` 23** (migration 23 = the `bindings` table and its two unique indexes). Pins adapted: `test/jobs-unit.test.ts`, `test/usage-cost.test.ts`.
  - **Fixture adaptations (honest, additive, no assertion weakened):** `test/wait-factory.test.ts` (`WAIT_EVENT_KINDS` grew by the four GitHub kinds), `test/github-unit.test.ts` (the bundled skill folder grew `watching.md`), the two `SCHEMA_VERSION` pins above, and `test/compaction-threshold-summary-factory.test.ts` (its "over the budget, below 99 %" fixture's padding 5 700 → 4 300 characters: `watch`'s declaration and the longer `## Waiting` section grew the system prompt by ~300 tokens and pushed it over the 99 % mark; the bounds are unchanged). The bundled `github` skill changed, so `ensureBundledSkills` refreshes it (unless pinned) — its content hash changes.
  - **Test hygiene gotcha (worth knowing):** `test/github-watch-factory.test.ts` builds its own temp directory with `mkdtemp` and removes it in the same `t.after` that closes the Factory — a `tempDir(t, …)`-style directory hook registered separately runs **before** the Factory closes and hits the worker's FUSE Overlay (`EBUSY`), and forgetting the `rmSync(dir)` leaves `pat-a-mat-watch-factory-*` directories behind in `$TMPDIR` (they do not fail the run).
  - **Not covered (stated plainly):** the polling `EventSource` is not exercised end to end against a real loopback API (its tests are recorded responses plus the Factory tests with the fake source); no webhook source; a pull request that is a draft when watched is never re-observed for readiness; re-opening a merged/closed Binding by hand (there is no route to do it); a Subagent Agent's own `watch` is allowed by the store (`sa-N.slot` keys) but nothing tests it; two identities polling in one Factory is unit-arranged only (the poller groups targets by token).

- **30:** Git identities, the credential helper, the bundled `github` skill, Projects and issue-URL prompts. **ADR added:** `docs/adr/0013-github-api-client-seam-and-credential-delivery.md` (the GitHub REST client is one seam with an injected base URL, and credentials reach git and `gh` only through the environment). Choices for review:
  - **The identity's token is the named Secret `GH_TOKEN`** (`tokenSecret`, overridable per identity) — the environment variable `gh` itself reads, so `gh` is authenticated with no login step and the Secret's name is what appears in `[REDACTED:<NAME>]`. One identity per token Secret (`409`), because one Secret holds one value. `POST` requires a `token` (validated by the Secret rules: 8–8192 characters, no control characters); `PUT token` rotates the Secret's value; `tokenSecret` is fixed after create; `DELETE` deletes the identity **and** its token Secret. A Secret the Operator stored by hand under that name is adopted (its value replaced). `hasToken` reports presence; no response ever carries a value.
  - **The identity has a `host` field (default `github.com`)**, the host its credential helper answers for, and `GH_HOST` is set only for another host. Added because the e2e's HTTP remote is not github.com: without host scoping a repository pointing at any host would be handed the bot's token. Rejected: a helper that answers every host.
  - **Credentials reach git and `gh` only through the environment**: the granted Secret (as on any tool exec), `GH_TOKEN`, `GIT_AUTHOR_*`/`GIT_COMMITTER_*`, and the **credential helper as git configuration from the environment** (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`). No config file is written (nothing to mount or clean), nothing is on an argv, `podman inspect` holds no token, and the helper's `store`/`erase` are no-ops that consume stdin. The host clone uses the same helper through ticket 07's `SourceOptions.credentials` (env only). What a Session's Agent can do with it is stated in the docs: it can print `$GH_TOKEN`, and the output is redacted; a value written into the Sandbox stays in the Sandbox (ticket 09's residual channel).
  - **What the e2e actually proves about credentials.** A clone from a **path** asks for no credentials, so the e2e serves its bare repository over **`git http-backend` behind a small Node server requiring HTTP Basic auth** (`req.headers.authorization`); a request without the bot's credentials is answered `401` and recorded. Asserted: the clone's `git-upload-pack` request was refused without credentials and served with them; the push's `git-receive-pack` `POST` arrived with them; the branch is in the bare repository, committed as the bot (author and committer); `podman inspect` of the worker Container and a host-wide `/proc/*/cmdline` scan hold no token; the token is absent from the transcript, the faux trace, every API response, the daemon log, the fake `gh`'s recording, the mail, the Environment image and every file under the data directory but `secrets.json` (and the Sandbox, which the sweep skips by ticket 09's rule). **The one caveat:** the git HTTP server binds the host's **non-loopback IPv4**, because a rootless Container cannot reach the host's loopback (slirp4netns; `10.0.2.2` does not forward) and `host.containers.internal` is that address. The server is short-lived, needs the credentials, serves a temp bare repository with a fake token, and is off the network otherwise; the fake GitHub REST API stays on `127.0.0.1`. The test skips (with a diagnostic) on a host without a non-loopback IPv4.
  - **`gh` in a Container is the Environment's job.** The Factory sets `GH_TOKEN`; the image must ship `gh`. The test Environment's Dockerfile layers a **scripted fake `gh`** on `localhost/pat-a-mat/git-base:1` (Debian + git, built once by the global setup) from a base64 heredoc — no network in the test, nothing of the token in the Dockerfile or the image. The fake records `ARG` lines, `GH_TOKEN set|unset` (never the value) and the cwd to `/scratch/.gh-invocations`, and answers `pr create` with a plausible URL. The e2e asserts the recorded argv is exactly `pr create --base main --head feature/t30 --title … --body …` and that `GH_TOKEN` was set.
  - **The bundled `github` skill** lives at `src/skills/bundled/github/` (`SKILL.md`, `branches.md`, `pull-requests.md`, `reviews.md`, `ci.md`, `issues.md`), is seeded into the library on every start with `source: {kind: "bundled", ref: "pat-a-mat:github"}`, is refreshed when the bundled files change **unless pinned**, and never overwrites a skill of the same name the Operator installed from elsewhere. It is **auto-attached only to Sessions with an identity** (added to the Session's skills, so it is in `/skills` and in the system prompt's `## Skills`). Both rules are stated verbatim in the SKILL.md ("Never push to protected branches", "Never merge") and the unit test asserts both plus every recipe topic; the rules also appear in the frontmatter description so the listing shows them.
  - **Projects**: fields `id`, `name`, `repo{url,branch}`, `environment`, `workflow`, `model`, `bindings`, `skills`, `secrets`, `identity`, `recipients`, `allowlist`, `options`, `limits`, `tokenBudget` (the ticket lists Environment, workflow, bindings, skills, Secrets, identity, recipients, Allowlist; `model`, `options`, `limits` and `tokenBudget` were added so "launch in a Project" needs no per-launch answers, and `limits` stores only the fields the Project names). `allowlist` is validated GitHub logins, deduplicated, and **stored only** (31/34 read it). `PUT` replaces a list wholesale and keeps fields it omits; a refused write stores nothing. Everything a Project names is validated on write and again at launch; a Project with no `workflow` is checked against the one-shot Workflow's Slots and options.
  - **The merge rule of every launch field** is in `docs/v2/api.md` (a table) and each rule has a test in `test/projects-api.test.ts`: model/workflow/environment/identity/`tokenBudget` — the launch's wins, `identity: null` means none even when the Project names one; bindings — **per Slot**, the launch's binding replaces the Project's whole binding for that Slot; skills and Secrets grants — **the union** (Project's, launch's, Slot/definition skills, the identity's token Secret, `github` when there is an identity); recipients — **replaced** by the launch's list else the Project's else the Operator's address; options — merged by name; limits — field by field; `source` — the launch's, else a `clone` of the Project's repository (an explicit `empty` stays empty). `model` became **optional** in `LaunchSessionRequest` (required when neither the launch nor the Project names one).
  - **The Session records `project` and `identity`** (both required nullable fields — shape growth; two existing fixture pins adapted: `test/events-hub.test.ts`'s `sessionOf`). The Tombstone's `project` is now filled (ticket 14's placeholder); `prLinks` is still ticket 31's.
  - **An issue URL is the prompt only when the whole prompt is the reference** (`https://github.com/<owner>/<repo>/issues/<n>`, `github.com/...`, `<owner>/<repo>#<n>`, or `#<n>` against the Project's repository when that is a GitHub URL). A task that merely mentions an issue makes no request. The fetch goes through `GitHubApiClient` with the Session identity's token as `Authorization: Bearer …`; base URL `FactoryOptions.githubApiUrl` → `PAT_A_MAT_GITHUB_API_URL` → `https://api.github.com` (**no test path falls back to it**: `test/helpers/daemon.ts`'s `baseEnv()` deletes the variable so a runner value cannot leak either). The composed prompt is a fixed 5-line header (repository, number, title, URL, author, labels) plus the body clipped at 20 000 characters. **Failure is an error before anything is created, with no fallback to the raw prompt**: `400 issue_identity_required` (no identity to fetch with), `400 issue_not_found` (the API answered 404), `502 github_api_error` (anything else).
  - **The GitHub API client seam** (`src/github/api.ts`) is one class with `getIssue` today; tickets 31–33 add methods to it. It takes the token per call (the Factory passes the Session's identity token) and never logs or embeds it.
  - **Dashboard**: two new pages (`#/identities`, `#/projects`) and a Project selector in the launch form that pre-fills source, Environment, Workflow, Slot bindings, model, identity, skills, Secrets, recipients, limits and budget; identity token fields are write-only and cleared on save. A browser launch from the form does **not** auto-approve Final approval (unchanged behaviour; the new browser test approves through the API).
  - **The first-run setup's `git-identity` step stops saying "not built yet".** It used to read "arrives with the GitHub integration and Projects (ticket 30); there is nothing to configure yet". Now `GET /api/setup` reports the step as `done` once a Git identity is stored (`Git identities: <logins>`), otherwise its note points the Operator at the Identities page (`GIT_IDENTITY_NOTE`); the step stays `optional: true` and never enters `missing`, so it cannot hold the flow back, and the wizard does not create the identity itself (it links to `#/identities`). The old note was pinned by `test/setup-api.test.ts` and `test/setup-browser.test.ts`; those assertions were replaced, not dropped, and the new behaviour has a test of its own.
  - **Fixture adaptations (honest, additive):** `test/skills-api.test.ts` and `test/dashboard-skills.test.ts` no longer expect an empty Skill library (a fresh library holds the bundled `github` skill) — they use `librarySkillNames(daemon)` and assert `["github"]` where they meant "no skill of the Operator's"; `test/usage-cost.test.ts` and `test/jobs-unit.test.ts` pin `SCHEMA_VERSION` 22; `test/events-hub.test.ts` `sessionOf` gained `project: null, identity: null`. No assertion was weakened.
  - **Not covered by tests (stated plainly):** a Session with an identity whose Environment has no `git` (the helper is set, nothing runs it — no test); two identities in one Factory used by two Sessions at once (unit-tested at the service level only); `gh` against a non-github host (only the env var is asserted); a PROJECT's `model` on a real (non-faux) Provider (validated by `parseModelSpec` + `providers.endpoint`, unit-tested for the faux one and the unknown-provider case).

- **29:** the `handoff-restart` Compaction strategy. **ADR added:** `docs/adr/0012-a-handoff-replaces-the-agent-conversation.md` — the SPEC says the Agent "writes its own handoff note and continues in a fresh context", but ADR-0011 makes compaction a pure transform that changes only what one request carries; a fresh **conversation** needs a runtime decision, which ADR-0012 makes. Choices for review:
  - **A strategy may declare a handoff, and a handoff is a restart.** `CompactionStrategyEntry.handoff: true` (internal to the registry; not exposed by `GET /api/compaction-strategies`) marks a strategy whose result restarts the Agent instead of replacing one request. Its result carries `handoff: { entries }` besides `messages`; the framework adds the compaction record's id and hands the runtime `{ messages, handoff: { id, entries } }`. The three earlier strategies are untouched and still pure one-request transforms, and nothing in the framework applies a handoff to a strategy that did not declare one.
  - **The conversation is replaced in the runtime, and only there (the new decision).** `PiAgentConversation` sets `agent.state.messages` to the fresh context (so the request in flight and every later request carry it) and uses pi's `prepareRequest` hook to swap the loop's own `currentContext.messages` for the fresh context plus whatever the loop appended after the handoff point (so the handoff request's own answer and tool results survive into the next request of the same run). Rejected alternatives: a `transformContext` that hides messages (the transcript-driven `inspectPhase`/recovery would still see the old history as the conversation's tail, and the next request would compact again on every turn), and opening a second `Agent` (pi's session/state semantics, `onMessage` ordering and `continue()` would all need a parallel path).
  - **The transcript is never rewritten; the boundary is the entries' `handoffId`.** The note, the state and the instruction to continue are appended as `user` entries with `source: "factory"`, purposes `handoff-note`/`handoff-state`/`handoff-continue` and `handoffId` = the compaction record's id. `replayedEntries` (the only place the replay differs from the transcript) rebuilds the recovered conversation as the bootstrap (entries before the first assistant entry or the first handoff entry) + the **last** handoff's group + every entry after it. No side file, no column, no migration: `SCHEMA_VERSION` stays **21**. Every other reader (`inspectPhase`, the `wait`/Job/child lookups, usage dedupe, `consumed`) still reads the whole transcript, and the tests assert a `wait`, a tool call and a submission all work after a handoff.
  - **The note writer is the Agent's own model unless the Slot names a compaction model.** The SPEC says "the agent writes its own handoff note", so `requiresModel` is **false** and the Factory resolves the Slot's Agent model a second time as a `CompactionModel` handle — through the same `resolveCompactionModel` path, the same Provider limits and the same usage keys (`aux:compaction:<session>:<slot>:<seq>:1`) — which means on the faux Provider the note writer is scripted under `<slot>:compaction` and a script without it is `400 faux_script_invalid` **at launch** (consistent with ticket 26's rule for a named compaction model). A `compaction.model` on a `handoff-restart` binding overrides the writer (an operator may want a cheaper model for the note); the record's `compactionModel` still reports only what the Slot named, and `notes` says which model wrote the note. Rejected: a fourth "requires the Agent model" strategy kind in the API shape (the flag stays internal).
  - **The fresh context's exact shape, and its markers.** `[system and the Session's opening, unchanged]`, then `[handoff note: written by the Agent before the restart]\n<the note, whitespace trimmed>`, then `[session state: reported by the Factory at the handoff]\n<the Session state>`, then `Continue the task from the handoff note and the session state above.` — three `user` messages, one text block each, one timestamp (the last message's, never the clock). The handoff's "bootstrap" is every message before the first assistant message **minus the messages a previous handoff inserted**, which is what makes a second handoff replace the first fresh context instead of accumulating notes. The headers deliberately do not start with `[context compaction `, so `truncation` never shrinks them.
  - **The note-writing request.** `complete({ systemPrompt: HANDOFF_NOTE_PROMPT, messages: <the conversation without the Agent's leading system prompt> })`, no `maxOutputTokens`: the writer reads the whole conversation (the pending tail included) under a fixed instruction, so the prompt is cacheable and the request has exactly one system prompt. Rejected: putting the Agent's own system prompt in the messages too (two system prompts, and mid-conversation system messages are collapsed by several Provider APIs).
  - **The Session state is the Factory's, rendered when the compaction runs.** `renderHandoffState` (`src/sessions/handoff-state.ts`) renders `workflow`, `session`, `status` (with paused), `agent: <slot>, role <role>, agent <id>`, `plan` (status, version, title, tasks done + each task's status), `subagents` (count by status), `usage` (tokens and micro-USD) and `token budget`, one `key: value` line each, plus `at:` (the Factory's clock — the only non-reproducible line, last so a test can ignore it). It reaches the strategy through a new **fifth** argument, `CompactionRunContext` (`{ sessionState }`), frozen, rendered only for a `handoff` entry; the strategy stays pure. Rejected: making the strategy read the Session (it would stop being a pure transform) and passing the state message itself (the strategy could not then place it in the fresh context or count it in the budget).
  - **Fitting the budget: clip the note, then the state, never the bootstrap.** If the fresh context is still over `promptBudget`, the note text is clipped to the **longest prefix** that fits (binary search, plus `[handoff note clipped to fit the context budget]`), floor `HANDOFF_MIN_NOTE_CHARS` = 200 characters; then the Session state the same way, floor `HANDOFF_MIN_STATE_CHARS` = 100. The bootstrap and the instruction to continue are never cut; a budget too small for the bootstrap stays over (`overBudget: true`) with **one** model call. `truncateMessages` is not used here: it keeps "the last assistant turn" and the fresh context has none, so it would return the list unchanged.
  - **Edge cases, decided.** Empty/blank answer → the placeholder `(the Agent wrote no handoff note: nothing of the old context was carried over)` plus a notes clause (never a silent gap). No Session state → the state message says `(the Factory reported no session state for this handoff)` (the shape stays four parts). A note writer that throws (or a bootstrap-only context with no model) → the strategy throws / returns unchanged per ticket 26's rule: the request goes out uncompacted, no row, no usage, **no handoff**. Bootstrap-only context → unchanged with `only the bootstrap is in the context: nothing to hand off yet` and no call. A second handoff → bootstrap + new note + new state + continue, and the writer reads the previous note.
  - **The log row and the cost.** One ordinary `compactions` row: `strategy: "handoff-restart"`, `request` the conversation's request ordinal, `tokensBefore` the context the request would have carried, `tokensAfter` the fresh context, `budget`, `overBudget`, `compactionModel` (the Slot's, or null), `costMicros` and `usageKey` of the note call, `notes` the sentence above. The note call is an ordinary compaction-model call, so it takes a Provider slot, counts towards the Session's token budget and is idempotent by key (asserted).
  - **Fixture pins, honestly.** The four existing tests that named `handoff-restart` as the unknown-strategy example now name `no-such-strategy` (`test/compaction-e2e.test.ts`, `test/compaction-factory.test.ts`, `test/compaction-threshold-summary-factory.test.ts`, `test/compaction-truncation.test.ts`) — the SPEC's four names are all registered now — and the registry / strategy-list pins in `test/compaction-truncation.test.ts`, `test/compaction-threshold-summary.test.ts`, `test/compaction-triage-walk.test.ts`, `test/compaction-triage-walk-factory.test.ts` and `test/compaction-e2e.test.ts` gained the fourth entry (the e2e's `GET /api/compaction-strategies` deep-equal gained the whole row). `test/helpers/compaction.ts` passes the new fifth argument and, for a result with a `handoff`, checks the Agent's own bootstrap. No assertion was weakened and no strategy's existing test changed its meaning.
  - **Not covered by tests (stated plainly).** A child (Subagent) Agent whose Slot inherits `handoff-restart` — the wiring is the same (`<subagentId>.<slot>:compaction` for the note writer) but no test exercises it; a handoff in the middle of a `planned-one-shot` or `multi-task` Workflow (the phase/handoff counting is transcript-based and unchanged, and the one-shot path is what every test uses); a handoff for a `scratch` or `review` Slot (it has a fresh Container view per phase, but the conversation — and so the handoff — works the same way).
- **28:** the `triage-walk` Compaction strategy. **No new ADR** (ADR-0011's decisions stand unchanged; the seam already carries a `systemPrompt` plus an ordered `messages` list, so the cached prefix is expressed inside `CompactionModelRequest` without adding a field — the request shape is documented in `docs/v2/compaction.md` rather than fixed in the interface). Choices for review:
  - **One option, `windowSize`** (whole number 1–200, default 20): the number of consecutive interactions one compaction-model call is asked about. Declared as a `CompactionOptionSpec` on the registry entry, so the launch form and `GET /api/compaction-strategies` expose it and `resolveCompactionOptions` validates it (`400 invalid_compaction_option` for unknown names, non-whole or out-of-range values) with no schema change (`SCHEMA_VERSION` stays 21; the effective record `{windowSize: N}` is persisted on the Session's binding). Only one option was added on purpose: "about 20 interactions per call" is the one knob the spec names; a threshold option was not invented (the framework's `promptBudget` trigger decides when triage-walk runs at all).
  - **Interaction ids and the shared grouping.** `src/compaction/units.ts` now holds `interactionUnits` (moved from `threshold-summary.ts`, re-exported there so existing imports work) and `historyStartOf`; both model-driven strategies use it. An interaction is an assistant message with the `toolResult`s that follow it, or any other single message. Ids are `i0`, `i1`, … by global 0-based history index (not per window), so a decision names the same interaction in every window question. The answer's `id` may also be the bare history index (number or digit string) — accepted as an equivalent reasonable shape.
  - **The cached-prefix request shape.** Each call is `complete({ systemPrompt: TRIAGE_WALK_PROMPT, messages: [prefix, question] })` with exactly two `user` messages: `messages[0]` is `renderTriageSession(...)` — a deterministic text rendering of the whole session (bootstrap tagged `[bootstrap]`, every interaction tagged `[iN]`, messages rendered as role + `text:`/`thinking:`/`toolCall <id> <name> <args JSON>`) computed once before the loop from the untouched input; `messages[1]` is `triageWindowQuestion` (`Triage window W of N. It covers interactions: …` + JSON format + the ids again in order) and is the only differing part. No clock, counter or window number enters the prefix; no `maxOutputTokens` is sent (the model's own cap applies). The seam-3 test asserts byte-for-byte equality of `[systemPrompt, messages[0]]` across three calls and that the three questions differ. Caching itself is the provider's business; the strategy only guarantees the stable prefix.
  - **Windows partition the history exactly once.** Consecutive slices of `windowSize` in order, last window possibly smaller; a history shorter than one window is one window; exactly `windowSize` is one window (no empty trailing window); a bootstrap-only history (no assistant message) makes no call and returns the input with `only the bootstrap is in the context: nothing to triage`. Coverage in the test is derived from the interaction ids named in each recorded question (plus the "in this order" line), never from the strategy's bookkeeping.
  - **Answer schema and per-decision message semantics.** `{"decisions":[{"id":"i12","decision":"keep"|"keep-output"|"summarize"|"drop","summary":"…"}]}`. `keep` unchanged; `keep-output` keeps the interaction's tool results and reduces the assistant message to a call skeleton (text and thinking blocks dropped, each `toolCall` becomes `{type, id, name, arguments: {}}` with other block fields and the message metadata kept) so calls still pair with results — an interaction with no tool result or no tool call is kept unchanged rather than dropped; `summarize` replaces the whole interaction with one `user` message, one text block `[triage note: interaction iK, M messages]\n<replacement text verbatim>` (never a tool call/result, no `toolCallId`, timestamp = the interaction's first message so it is deterministic); `drop` removes the whole interaction. Every decision applies to a whole unit, so pairing holds by construction and `repairPairing` is not needed before the fallback.
  - **Malformed output defaults to keep and is counted.** Plain JSON, a fenced block and JSON wrapped in prose are all read (prose → first `{` … last `}`). An unusable answer (non-JSON, empty, not an object, no `decisions` array) keeps **every** interaction of its window; an unknown decision, `summarize` with missing/non-string/blank `summary`, an entry with no usable id, an interaction named twice (ambiguous), or a window interaction with no decision keeps **that** interaction and applies the others. Extra fields and entries for ids outside the window are ignored. `malformed` counts **interactions kept by default** (not answers or entries), and appears in the notes as `; malformed: K interaction(s) kept by default for malformed model output` — the single logged count (notes are the seam's only reporting channel). A compaction model that **throws** propagates per ticket 26's rule (framework logs the failure, request goes out uncompacted, no compaction row; any usage rows already written for earlier window calls stay — the ordinary provider rule).
  - **Budget check and fallback.** The applied result is measured with the one counting rule; over `promptBudget`, `truncateMessages` runs in-process with **no further compaction-model call** (the test asserts the call count equals the window count), and the notes append `, but still over the budget (A > B): <what truncation did>`. A bootstrap + last kept turn over the budget stays over (`overBudget: true`), like every strategy's impossible case. The fallback was chosen over dropping more interactions or asking the model again: one compaction runs its windows once (ADR-0011's no-loop rule).
  - **Multi-call cost and usage.** Each window call is recorded by the Factory's handle under `aux:compaction:<session>:<slot>:<seq>:<call>` (call = 1, 2, … in window order); `costMicros` on the compaction row is their sum (null if any call's model was unpriced), `usageKey` is set when at least one call was made. A replay of the same compaction re-uses the ordinal and the per-call keys, so `recordUsage`'s `ON CONFLICT DO NOTHING` bills nothing twice (tested in `test/compaction-triage-walk-factory.test.ts` by re-running the provider against the real store). A mid-compaction token-budget block can pause the Session while the remaining window calls still finish inside the same `compact()` call — documented, and the ordinary `token_budget` pause results.
  - **Registry and production default.** `defaultCompactionRegistry` registers `triage-walk` third, after `truncation` and `threshold-summary`; `requiresModel: true`. `PLANNED_COMPACTION_STRATEGIES` still lists all four SPEC names; `handoff-restart` is the only remaining unregistered one. Existing tests that pinned the registry names or used `triage-walk` as the "unknown strategy" example were adapted additively to use `handoff-restart` (`test/compaction-e2e.test.ts`, `test/compaction-factory.test.ts`, `test/compaction-threshold-summary-factory.test.ts`, `test/compaction-truncation.test.ts`) and the registry-name pin in `test/compaction-threshold-summary.test.ts` gained `triage-walk`; no assertion was weakened.
- **27:** the `threshold-summary` Compaction strategy. **No new ADR** (ADR-0011's decisions stand; it was updated additively for the seam's optional fourth argument and the option specs). Choices for review:
  - **Option names, shape, defaults, bounds.** `bindings.<slot>.compaction.options` is a record by name; `threshold-summary` declares `thresholdPercent` (X, default 80) and `oldestPercent` (N, default 50), each a whole number 1–99 (`CompactionOptionSpec`: name, description, default, min, max). Validation at launch is `400 invalid_compaction_option` for an unknown name, a non-whole value or a value outside the range; a non-number is `400 invalid_request` from the schema. A strategy that declares no options (`truncation`) accepts `{}` only — including when a Slot gives options without a strategy name. Check order: strategy name → options → required model (`compaction_model_required`) → model resolution. The **effective** options (defaults filled in) are persisted on the resolved binding (`bindings[].compaction = { strategy, model|null, options }`; `{}` for truncation), survive a restart and are inherited by a child Workflow's Slot with the rest of the binding. `SCHEMA_VERSION` 21 with a migration that changes no SQL (the options are inside the existing `sessions.bindings` JSON; `parseBindings` defaults a missing record to `{}`).
  - **X is a share of `contextWindow`, checked with integer arithmetic** (`estimateMessagesTokens(messages) * 100 >= contextWindow * X`): below X% the input comes back unchanged with zero model calls and a note saying so. It is deliberately independent of the framework's `promptBudget` trigger: a context over the budget but under X% goes out unchanged and the compaction row says `overBudget: true` (and `usageKey: null`, `costMicros: null`). Default X = 80 sits at or under `promptBudget`'s usual share; a higher X is allowed and documented as leaving over-budget contexts alone until it is reached.
  - **N is a share of the history's tokens, cut on whole interaction units.** History = messages after the bootstrap. Units = an assistant message with the `toolResult`s following it, or any other single message. Selected = the smallest prefix of units covering at least `ceil(N% of the history)` (rounded **up**; at least one unit and, when there is more than one, the newest unit is always kept); the newest part is passed through unchanged. Rounding up to a unit rather than to a message count or exact token share is what makes pairing hold on multi-call turns and result groups; `repairPairing` remains the final pass.
  - **The summary call and the note.** One `CompactionModel.complete({ systemPrompt: THRESHOLD_SUMMARY_PROMPT, messages: <the selected messages> })` per compaction, no `maxOutputTokens` (the model's own cap applies), the bootstrap never included. The answer becomes one `user` message with one text block: `[compaction summary: the oldest N% of the history (M messages)]\n<answer verbatim>`, inserted after the bootstrap, `timestamp` = the first summarised message's (never the clock). The header does not start with the truncation marker `[context compaction `, so `shrinkCompactionNote` never cuts it. An empty answer is a header-only note.
  - **Fitting the budget.** If `bootstrap + note + kept` is still over `promptBudget`, the `truncation` heuristics run on that result in-process — no second model call — and the notes say so; the impossible case (bootstrap + note + last turn over the budget) stays over with `overBudget: true`, like truncation's. Chosen over dropping more units or a second summary call: one model call per compaction is the framework's rule (ADR-0011) and truncation already has the fit logic.
  - **Failure paths.** A missing compaction model or a model that throws (a failed/aborted model request) makes the strategy throw: the framework logs it and sends the request uncompacted with no compaction row and no usage row. Below X% no model is needed at all.
  - **A no-call compaction records no usage key.** Ticket 26's provider set `usageKey` whenever the Slot named a model, even when the strategy made no call; it is now `null` when `calls === 0`, matching the documented meaning ("the base of the usage records … or null when no model was called"). For truncation nothing changes (no model, null); for threshold-summary below X% it makes the row honest (a `usageKey` with no rows under it is gone).
  - **The production registry.** `defaultCompactionRegistry` now registers `threshold-summary` second after `truncation`, so the daemon and `GET /api/compaction-strategies` expose it (the launch form offers it; `compactionStrategyList()` reports each strategy's option specs). `PLANNED_COMPACTION_STRATEGIES` stays the four SPEC names; `triage-walk` and `handoff-restart` remain `400 unknown_compaction_strategy`.
  - **UI exposure.** The launch form renders one number input per declared option of the chosen strategy (`launch-slot-<slot>-compaction-option-<name>`; placeholder `<default> (default, <min>–<max>)`; `min`/`max`/`step=1` from the spec; empty = default; a non-integer is refused client-side, out-of-range is refused by the browser's own validation and by the daemon's `400 invalid_compaction_option`). The Session page gained a Slots section listing each binding's compaction with its effective options (`session-slots`, `session-slot`, `session-slot-compaction`, `session-slot-compaction-options`).
- **26:** the compaction framework. **ADR added:** `docs/adr/0011-compaction-is-a-pure-transform-before-each-request.md` — the SPEC fixes the interface but not where it runs, what it may change or how a compaction model is reached; tickets 27–29 and R3 build on all three. Choices for review:
  - **The seam's shape.** `CompactionStrategy = (messages: readonly Message[], budget: ContextBudget, compactionModel?: CompactionModel) => CompactionResult | Promise<CompactionResult>` with `CompactionResult = { messages: Message[]; notes?: string }`. The SPEC's `(messages, budget, compactionModel?) → messages` is kept; the result is an object so a strategy can say in one line what it did (the compaction log's `notes`), and a strategy may be synchronous (truncation is) or asynchronous (a model call is). `budget` is a `ContextBudget` (`contextWindow`, `maxOutputTokens`, `outputReserve`, `promptBudget`), not a bare number, because tickets 27–29 need the window for their own thresholds.
  - **The compaction model handle.** `CompactionModel.complete({systemPrompt?, messages, maxOutputTokens?}) → {text, usage}` — one conversation in, one text and its token counts out. Deliberately not a `Provider`/`resolveModel` handle: a strategy must not be able to do anything else with a Provider. The Factory resolves the Slot's compaction model with `resolveModel` (any configured Provider, its limits and key) and records every call itself, so the strategy cannot forget to.
  - **The counting rule and the budget formula.** `estimateMessageTokens = ceil(JSON.stringify(message).length / 4)` summed over the list; `outputReserve = min(maxTokens, floor(contextWindow / 4))`; `promptBudget = contextWindow - outputReserve`; a request compacts when the estimate is **greater** than `promptBudget` (exactly at it does not). One function each (`estimateMessagesTokens`, `contextBudgetFor`, `needsCompaction`), used by the trigger, the strategies, the log and the tests. It is a character estimate, not pi-ai's `usage`: a reported usage says nothing about the *next* request before it is answered, and the faux Provider's numbers are scripted, so a size-based estimate is what makes the threshold deterministic in a test. **A quarter of the window** as the reserve is a judgement call (the whole `maxTokens` could be reserved, which would leave a small model almost nothing); it is one constant in one function.
  - **No compaction loop (thrash rule).** A strategy runs **at most once per model request**, and whatever it returns is what the request carries — even when the result is still over the budget, which the record flags as `overBudget: true`. The next request compacts again from the Agent's full transcript (a new request, a new compaction), never in a loop over the same result. A budget too small for the bootstrap and the last assistant turn is the common case of this, and the bootstrap (every message before the first assistant message: the system prompt and the Session's opening) and the last turn are never cut; `truncation`'s `notes` says so.
  - **What "bootstrap" means.** Every message before the first assistant message. It is v1's head rule exactly, and in v2 it is the system prompt entry plus the Session's opening (and any Factory message before the first answer).
  - **Where it runs and what it changes.** Inside `PiAgentRuntime`'s `streamFn`, after the before-request gate and before `model.streamSimple`, replacing only the `TranscriptContext` handed to the stream. The JSONL transcript, the Agent's messages and therefore `inspectPhase`, the wait/Job/child lookups, usage dedupe and recovery are untouched (asserted in the e2e: the whole 100 kB tool result is still in the transcript while the request carried the omitted note). `OpenConversationOptions.compaction` is the only runtime change; Workflows know nothing about compaction. The SPEC names pi's `transformContext`/`prepareRequest`/`prepareNextTurn` hooks: pi-agent-core 1.10.0 exposes `streamFn` (the hook we already own) and no separate `transformContext`, so the transform lives there — the same seam, one place, and it also covers `continue()`.
  - **The port from v1.** All six of v1's rules, in v1's order, with v1's constants (8000-character clip, 500-character argument strings, 200-character note reserve → 50 tokens, the note texts). Two deliberate differences: the budget is in tokens (above) and v1's compaction **note** lives in the transformed request only, never in the transcript — so a v2 compaction's input is the full transcript, there is never a marker in it, and v1's "drop thinking from sessions older than the previous one" never fires (thinking is off in v2 anyway). The functions are ported and tested as they were, and `repairPairing` was added as a last pass so a strategy can never hand the model half a tool interaction (a result without its call, or a call without its result, is dropped with its partner).
  - **Per-Slot config.** `bindings.<slot>.compaction = { strategy?, model? }`, resolved to `{strategy, model|null}` and persisted on `Session.bindings[]` (no new column: the bindings JSON grew a field and `parseBindings` defaults a pre-26 row to `truncation`/null). Validation at launch, before anything exists: `400 unknown_compaction_strategy` (listing what is registered), `400 compaction_model_required` (a strategy with `requiresModel` and no model), the ordinary model errors for a compaction model that does not resolve. A compaction model on the faux Provider is resolved at launch too, so its script key (`<slot>:compaction`) must exist — otherwise `400 faux_script_invalid`. **Tiers do not override compaction** (a child Workflow's Slot inherits the Session's binding for the same Slot id, else the same Role, else truncates): the ticket asks for per-Slot at launch and a Tier's job is matching effort to difficulty, not compaction.
  - **The registry as the injection seam.** `CompactionRegistry` + `FactoryOptions.compactionStrategies`; `GET /api/compaction-strategies` is new (the launch form needs the list, and a later ticket needs one place to add a name). `truncation` is `requiresModel: false`; `PLANNED_COMPACTION_STRATEGIES` documents the four names without registering the other three. The daemon passes no extra strategies: a Slot naming `triage-walk` today is `400 unknown_compaction_strategy`.
  - **The log.** New `compactions` table, migration 20 (`SCHEMA_VERSION` 20), one row per compaction with the fields listed in `docs/v2/api.md`; `id` is `cmp_<session>_<slot>_<seq>` and the insert is idempotent, so a retried request cannot log twice. `seq` numbers an Agent's compactions from 1 and is also the usage key's ordinal. `tokensBefore`/`tokensAfter` are the same estimate as the trigger (never a Provider's reported usage); `costMicros` is the sum of the compaction-model calls' recorded costs and **null** when no model was called or one call was on an unpriced model. `request` is the ordinal of the request in the Agent's conversation (a counter the runtime keeps across `send`s; `beforeRequest`'s per-run `requestIndex` is unchanged and not reused).
  - **Compaction-model usage.** `Factory.recordUsage` with `requestKey = aux:compaction:<session>:<slot>:<seq>:<call>` — durable and replay-stable, so cost rolls up (ticket 13) and counts towards the token budget (ticket 22) with no new hook, and a crash cannot bill twice (tested).
  - **Events and the agent page.** A new `compaction` `FactoryEvent` kind, routed like `job.updated` (overview, the Session's view, the Agent's transcript view), plus `GET /api/sessions/{id}/agents/{slot}/compactions`. The agent page has a Compaction panel with the test ids listed in the notes; the cost cell shows the Dashboard money format and the raw micro-USD so both can be asserted.
  - **For 29 (handoff restart).** A strategy cannot replace an Agent's conversation from a pure transform — it can only change what one request carries. Ticket 29 will need a new decision (a runtime operation that opens a fresh conversation from the stored messages), which is why the framework deliberately has no such call today; it is listed under "Deliberately not here yet" in `docs/v2/api.md`.

- **25:** `wait` and the event bus. **ADR added:** `docs/adr/0010-waits-wake-on-a-factory-event-bus.md` — the SPEC left open where a wake-up event comes from and how a wait survives a restart, and ticket 31 builds on both. Choices for review:
  - **The event kinds.** Exactly four and no aliases: `job_completed`, `human_message`, `timer`, `child_finished`. The ticket's words ("Job completed, human message, timer, child finished") are the names, in snake_case like every other enum in the schema. Ticket 31 adds its GitHub kinds to `WAIT_EVENT_KINDS`. An unknown kind is a `Correction:` that lists the known ones.
  - **`wait` arguments.** `for` (a non-empty array of kinds, duplicates collapse) and `timeout` (milliseconds, a whole number 1 … 604 800 000, i.e. 7 days). `for: ["timer"]` needs a `timeout` — the timeout *is* the timer; a `timeout` with any other kind adds `timer` to the wait's kinds, so a timeout is always a wake. The 7-day cap is the smallest sensible limit (a longer wait is a `timeout` per call, or `human_message` with no timeout at all). Chosen over durations in seconds or an ISO timestamp: the ticket says `timeout?` and the rest of the API speaks milliseconds.
  - **The tool result is recorded at once** (`terminate: true`), not on wake: the turn ends with it, so `openToolCalls` never sees an open `wait` call, a restart is never reported as "interrupted", and the transcript records what the Agent was waiting for. `inspectPhase` reads it as `next: "wait"` (never a nudge).
  - **`wait` is legal in every state and for every Role, and no Workflow declares it** (`alwaysLegal`, `sleep`). Its arguments are validated by the Factory (`prepareSleep`), not by a state's `validate` — so a Workflow is never asked about it and a `wait` cannot change state.
  - **Wake messages.** `job_completed` wakes with the **Job's completion message** itself (purpose `job-completed`, `jobId` + `waitWakeId`) — one message, not a wake plus ticket 24's notice; `human_message` wakes with the Operator's message (purpose `human`); `timer` and `child_finished` wake with `wait-wake` messages. A new purpose `wait-wake` and a new transcript field `waitWakeId`. A `job_completed` wake claims the Job so `pendingJobNotices` no longer queues it: the entry is the same message either way.
  - **A human message needs no wake row** (`human_messages` is its durable record, and `#pendingHumanMessage` delivers it at the boundary) — fewer rows, and the existing exactly-once rule is reused unchanged.
  - **Ordering**: wake rows (oldest first) → Job notices → human messages → nudge, at every turn boundary. **A wait is not entered while anything is owed**: `state.wait` is dropped and the pending message goes first (the Agent may wait again). This is also what the recovered path does, which is what keeps the live and replayed paths equal; the alternative (sleep first, deliver after the next wake) could leave a message sitting until the timeout.
  - **Durability**: two tables, `agent_waits` (one row per waiting Agent: kinds, timeout, **absolute** `deadline_at`) and `wait_wakes` (one row per wake owed: kind, ref, wait id, the rendered message text, `delivered_at`), migration **19**, `SCHEMA_VERSION` **19**. `deadline_at` is computed when the call is accepted, so a restart re-arms the timer from the deadline (a deadline that passed while the daemon was down wakes at once). The wake row is created before the sleeper is released; `wait_wakes_record` (unique on session+agent+kind+ref) makes recording the same wake twice a no-op, which is what a replayed `#startSubagents` does.
  - **Pause parks a wake as the pause gate parks a request**: the wake message is delivered into the transcript and the Agent's next model request waits at the gate until the resume (nothing is delivered twice). Chosen over holding the wake in the store until the resume: one mechanism for every pause, and the Agent's state is honest ("awake, waiting to make a request").
  - **Abort** releases the sleeper, cancels the timer and clears the Session's waits and wakes; **close** does the same but keeps the wait and wake rows for the resume (`#putToWait`'s `finally` deletes the row only when the Session is not closing, and `close()` cancels every bus timer so a wait with ten minutes left holds nothing); a Session that is over clears them.
  - **`wait: false` on `propose_subagent`** (async Subagents): `host.startSubagents` returns ids at once, the next opening is a new purpose `subagent-spawned`, each child's outcome is a durable `child_finished` wake for the parent Agent, and `host.subagentOutcomes()` (finished children of the run, in proposal order) lets a Workflow refresh `data.outcomes` — the multi-task Workflow does so on `submit_result` so the reviewer sees background children. `wait: true` (the default) is untouched: every ticket 20/21 test passes unchanged. A Session that completes with a background child still running stops it (bounded 10 s wait, then `SessionClosed` for the child) — chosen over waiting for it (a child could wait forever) and over leaving it running against a disposed Sandbox store.
  - **The view a woken Agent sees**: a throw-away view (read-only or scratch) is re-opened on wake, so an integrated Subagent's work is visible (the e2e asserts the orchestrator reads the child's file after the wake); a persistent Overlay and a Review view of a Checkpoint are not refreshed.
  - **Prompt guidance** lives in the shared `## Waiting` section of `systemPromptFor`, so every Agent — bundled definition or custom — is told not to `sleep` in `bash` and to use `wait`; the bundled worker and orchestrator prompts name the tool as well.
  - **`ProviderLimiter.inFlight()`** was added (public, documented for diagnostics) so a test can assert that a waiting Agent holds no slot; it also exposes a model's override buckets.
  - **A pre-existing flake fixed** (out of scope, small): `#killJob` untracks the Job before signalling so the Job watcher cannot record a kill as `failed`; it re-tracks if the kill fails.


- **Flakes to fix in R3** (seen while running ticket 26's full suite on a host at load 4–74; all of them in tests ticket 26 did not touch, all green when their file is run alone — **re-confirmed in ticket 27**: on the base commit `5fa40fd` in a worktree at load ~3.2, `test/jobs-e2e.test.ts`'s grace test and `test/parallel-tools-e2e.test.ts`'s parallel-turn span both fail the same way, and ticket 27's two full runs at load 5–12 also timed out `session-e2e`, `skills-e2e` and `provider-limits`, each green alone; **re-confirmed in ticket 28**: on a host at load 2.5–3.5 where Podman runs ran ~3x slower than ticket 27's, the full runs hit the grace, parallel-turn and `wait-container-e2e` flakes and `parallel-subagents-e2e`, while `wait-container-e2e` and `parallel-tools-e2e` passed alone; `jobs-e2e`'s grace test failed alone too):
  - `test/jobs-e2e.test.ts` → "the idle grace period does not stop a Container with a live Job": the assertion `daemon.output().includes("was stopped after") === false` is global over the daemon log, and the daemon legitimately logs `the worker Container was stopped after 1 s of idleness` for the idle period **before** the Operator's human message (the test sets a 0.5 s idle grace; the gap between `awaiting_final_approval` and the human message is longer than that under load). A focused repro fails 4/4 on this tree and 3/3 on ticket 25's tree (`3e1a531`), so it predates ticket 26. The fix is to assert on the state after the Job started (the test already checks the Agent's `container: "running"`): e.g. compare the daemon log's `was stopped after` count before and after the Job, rather than over the whole log. **No assertion was changed in ticket 26** (it would look like weakening an existing test without a reviewer's eye on it).
  - `test/multi-task-e2e.test.ts` → "the orchestrator is read-only …": occasionally the `write_file` tool result reads `could not write hack.txt: exit code 1` instead of the shell's `Read-only file system` message (the exec returned 1 with an empty stderr). Reproduced 0/6 rounds in isolation and twice in full runs; the assertion itself is right, so R3 should look at `PodmanContainer.exec` under contention (an exec that fails with empty stderr) rather than at the test.
  - `test/parallel-tools-e2e.test.ts` (the overlap/span assertions — ticket 28 saw "the mixed turn kept going after the failing tool" at 7 196 ms against its threshold while the 2 506 ms span check passed), `test/parallel-subagents-e2e.test.ts` ("both children's Containers exist"), `test/provider-limits.test.ts` (the 30 s request-budget window) and `test/recovery.test.ts` (the 120 s daemon-start wait): timing assertions that fail only when the host is heavily loaded. All passed in ticket 26's green run and in isolation.
  - `test/wait-container-e2e.test.ts` → "a waiting Agent's Container stops after the idle grace and starts again on wake, with its files" (advisor-observed during ticket 27's review; saw it once in ticket 28's runs and once alone): the test sees the Agent `waiting` and then calls `containerMountsOf(...)` → `podman inspect pat-a-mat-<session>-worker`, but the 1.5 s idle grace can stop and remove that Container before the inspect runs → `no such object`. It passed 3/3 alone on a quiet moment and in every earlier run, so it is a race, not a logic error. R3 should capture the Container id and its mounts while `AgentSummary.container === "running"` (or read the mounts from the daemon's record) instead of re-inspecting by name after the wait has begun.

- **24:** Background Jobs. The ticket named the shape; every choice below was the smallest sensible one. **No new ADR**: no architectural decision changed (the spec's own "background jobs that always report completion", "a container stops … once its agent is waiting and has no running jobs", and "`steer` and `continue` inject job results" are all implemented as written; Jobs reuse the existing exec, transcript, event and redaction seams).
  - **Job id and storage.** `job-1`, `job-2`, … **per Agent** (the Agent's key: `worker`, or `sa-1.worker` for a Subagent's Agent), derived from the Agent's existing rows so an id is never reused; the log files are named after it. One `jobs` table (migration 18, so `SCHEMA_VERSION` is 18), keyed `(session_id, agent_slot, job_id)`, with `command`, `cwd`, `status`, `exit_code`, `started_at`, `finished_at`, `notice_at`, `mount_paths` and `slot_overlay`. Rows go with the Session (`ON DELETE CASCADE`); archiving keeps them.
  - **Status enum.** `running`, `exited` (0), `failed` (≠0), `killed`, `interrupted`. Chosen over a `done`-style name and over separate `lost`/`aborted` values: `exited`/`failed` say which exit code to expect, and `interrupted` covers every "the process went away first" (no exit code).
  - **Execution.** A detached `podman exec -d` of a small runner script (`set -m`, `bash -lc <command>`, output to `/scratch/jobs/<id>.log`, pid file, exit status to `/scratch/jobs/<id>.exit` through a `.tmp` + rename). Alternatives rejected: a long-lived `podman exec` held by the daemon (blocks a handle and dies with the daemon), a Container-side supervisor (more surface, no gain), the kernel/`nohup` wrappers (no process group to kill). The command's exit status is a **file** the runner writes, not something inferred from a `podman` call, so the daemon never has to stay attached.
  - **Exit detection.** Host-side polling of the exit file (200 ms, one `setInterval`, `unref`ed, armed only while something is watched — no `fs.watch`, which is per-file and inotify-expensive). No process is signalled or `podman exec`'d to check whether it is alive; a Container that disappeared is noticed by `podman container exists` at most every 5 s per running Job.
  - **Kill.** `SIGTERM` to the whole process group (`kill -TERM -- -<pid>`), 2 s for the exit file, `SIGKILL`, 2 s more, then a `kill -0` check. The Job becomes `killed` with the runner's exit code (143 or 137) when there is one and `null` otherwise; **a killed Job produces no completion message** (the `job_kill` result is the report — the Agent already knows).
  - **Log path, naming and caps.** `/scratch/jobs/<id>.log` (and `.exit`, `.pid`) inside the Container, the Agent's own scratch bind mount on the host. The log is **not** capped at capture (a plain file in the Agent's scratch; ticket 14's accounting covers it); reads are capped instead: a tail reads the last 256 KiB (default 50 lines, at most 500), a line range reads the first 1 MiB (at most 500 lines per call, numbered `<line>\t<text>` like `read_file`). A tail prints plain lines with a header; a range prints numbered lines. Truncation is reported in a trailing note.
  - **Completion message.** Sent as a Factory `user` message with `purpose: "job-completed"` (a new `TranscriptPurpose` value) and `jobId` on the transcript entry (a new optional field), at the next **turn boundary the Factory controls**: after a turn of the Agent's phase ends without a control tool, and in a human turn before the Operator's message. It is **not** a nudge and does not count against `MAX_NUDGES`; `inspectPhase` ignores it. It carries the Job id, a one-line command excerpt, the status and the exit code, a `ran for …` duration and the `job_output` call — and **no output excerpt** (tokens the Agent did not ask for; `job_output` is one call away). Several pending Jobs go out oldest first, one message each. **It is not delivered at a phase's opening message, at `awaiting_final_approval` or while a Session is paused** — an idler Agent is not woken (that is ticket 25's `wait`/event bus); the row stays `notice_at IS NULL` and the API says `completionDelivered: false`. An Agent that always answers its phase opening with a control tool therefore never sees a notice that arrived between phases.
  - **Exactly-once.** `notice_at` marks delivery; the transcript entry's `jobId` makes the crash window safe (`#pendingJobNotice` marks a Job whose entry is already in the transcript instead of sending it again), the same rule human messages use since ticket 12.
  - **Recovery, and what "keep the Container" means.** Graceful `close()` keeps a Container with a live Job (and its mounts); `recover()` keeps such a Container across a **SIGKILL** too, skips it in `removeSessionContainers` and in the orphan sweep (`keepPaths`), re-mounts nothing (`openOverlay` reuses a view that is still mounted), and the resumed Agent **adopts** the Container (`containerExists` instead of `podman run --replace`). Only a Slot with a **persistent Overlay** is kept: a scratch or read-only Slot's view is throw-away and the next phase's Container replaces it, so its Job is `interrupted`. A Job whose Container is gone is `interrupted`; a Job whose exit file is already there is finished from it. A Session that fails to resume loses its kept Containers.
  - **The one real behaviour change to existing machinery.** `#scopeEffects.checkpoint` used to remove the worker's Container unconditionally; it now does so **only when the Checkpoint's key is new** (`sandbox.checkpointForKey`), so a replayed key (every recovery) neither freezes nor kills a kept Container. A **new** freeze still removes the Container and therefore **interrupts** a Job still running in it — so a worker that calls `submit_result` while a Job runs loses the Job (the bundled worker prompt says so). The alternative (refusing the freeze while a Job is live) would deadlock a Workflow whose submission a Job blocks; the alternative (letting the Container live through a freeze) breaks the store's "no view mounted while a Checkpoint is frozen" rule.
  - **Idle rule.** `#hasLiveJobs(sessionId, slot)` = any `running` Job of that Agent; asked by the idle monitor (`isIdle`), again before `remove()`, and honoured on the recovery path. When the last Job ends while the Agent is idle the grace **starts again** (`#rearmIdle`), so the Container is not kept for ever. The Container's `AgentSummary.container` is unchanged in meaning.
  - **Tools and `allowedTools`.** The three Job tools are bound to **every** Agent and are **not** filtered by an Agent definition's `allowedTools`; adding them to `AGENT_GENERIC_TOOLS` would change every definition file on disk and ticket 21's pinned tool list. Starting a Job still needs `bash`, which the list does filter. `bash`'s `background` parameter exists only when the Factory gives the tool a `background` callback.
  - **API and events.** `GET /api/sessions/{id}/agents/{slot}/jobs` → `{ "jobs": [...] }`; a new `FactoryEvent` kind `job.updated` (`sessionId`, `slot`, `job`) to `overview`, the Session's `session` view and that Agent's `transcript` view (not `inbox`). The agent page's Jobs panel reads the endpoint and applies `job.updated` — no polling added. No new error codes: `not_found` for an unknown Agent or Session on the jobs route; the tools' own errors are tool results.
  - **Schema version** 17 → 18 (migration 18); `test/usage-cost.test.ts`'s pin and `test/workflows-generic.test.ts`'s fake sink were adapted additively.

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

- **05:** Providers, model metadata and Provider limits. Decisions worth a human
  look, in rough order of how much they would matter to change:
  - **A Provider record per configuration, the faux Provider included.** The
    built-in faux Provider is seeded into SQLite at daemon start (`kind:
    "faux"`, `builtIn: true`, no key, cannot be created or deleted: `409
    invalid_state`). That is what makes its Provider limits editable like any
    other Provider's, which is how the tests set a concurrency cap, a budget or
    a retry policy. Its default limits are all **off** (`throttle.maxRetries:
    0`, `outage.budgetMs: 0`, no jitter) so a test that does not ask for limits
    fails fast instead of waiting out an 8 h outage budget; its model list is
    empty (the faux Provider answers any model id from its script).
  - **Secrets file shape.** `<data dir>/secrets.json`,
    `{"version":1,"secrets":{"provider/<id>":"…"}}`, written atomically (temp
    file + fsync + chmod 0600 + rename) inside the 0700 data directory. Ticket
    09 keeps its named Secrets in the same map under `secret/<NAME>`
    (`namedSecretName`). It is a plain named key/value store with no
    encryption: the protection is the file mode, as the spec says ("a separate
    file readable only by the owner (mode 0600)").
  - **Masking rule.** `maskKey(key)` = `••••` + the last four characters when
    the key is 8 characters or more, and a fixed `••••` otherwise (so a short
    key is never handed back whole). The API exposes only `hasKey` and
    `keyMask`; error messages, log lines and Session files never hold a key,
    and tests grep them for the sentinel key before and after a key change.
  - **Model reference syntax** stays `<provider>/<model>`. A Provider id is
    lower-case letters, digits and dashes (`[a-z0-9][a-z0-9-]{0,63}`); `catalog`
    is reserved because it is an API path segment. A catalog Provider must use
    the catalog's own id (`anthropic`, `openrouter`, ...), so one configuration
    per catalog Provider; custom endpoints take an id of the Operator's
    choosing.
  - **Which pi-ai functions.** The catalog comes from `builtinProviders()` in
    `@earendil-works/pi-ai/providers/all` (43 Providers, 1693 models, ~27 ms to
    import, ~390 kB of JSON in total) plus `getSupportedThinkingLevels()`
    (`off` filtered out → `reasoningLevels`) — not `getBuiltinProviders()`,
    which also lists `google-ai-ultra` that needs an app-supplied Google client
    and could not be called, so it is not offered. A request passes the stored
    key as `options.apiKey` to the provider's own `streamSimple`; pi-ai's
    auth/env resolution is never consulted and **no key is ever read from the
    environment**. Custom endpoints call
    `@earendil-works/pi-ai/api/openai-completions`'s `streamSimple` with a
    `Model` built from the stored metadata (`api: "openai-completions"`).
    `GET /api/providers/catalog` returns summaries and
    `GET /api/providers/catalog/{id}` one Provider's models, because the whole
    catalog serialises to ~400 kB.
  - **How 429, usage-limit and outage errors are recognised.** From the failed
    request's `AssistantMessage.errorMessage` text, in `classifyFailure`
    (`src/providers/limits.ts`). Throttle: 429, "too many requests",
    rate-limit, overload, usage-limit, quota, billing, allowance, "limit
    reached", "at capacity", slow_down. Outage: 5xx, gateway, network,
    connection/socket, timeout, "terminated", dropped stream, "temporarily",
    pool/table exhausted — pi-ai's `isRetryableAssistantError` wording plus
    v1's list. **Everything else is fatal and is not retried** — this is a
    deliberate departure from v1, which retried *every* non-429 non-overflow
    error because "a run is supervised"; for a daemon that would mean an 8 h
    wait on a rejected key, a 400 or a context overflow. A faux error turn is
    scripted as `{"stopReason":"error","errorMessage":"HTTP 429 Too Many
    Requests"}`.
  - **Backoff defaults.** Throttle: `baseMs` 1000, `maxMs` 30 000, `maxRetries`
    4, ±20 % jitter (v1 used a 30 s base with no retry cap and the 8 h budget
    for 429s; an adaptive per-Provider level replaces that: the delay doubles
    with every throttle and halves after a successful request). Outage: v1's
    numbers verbatim — `baseMs` 5000, `maxMs` 15 min, `budgetMs` 8 h, ±20 %
    jitter. A `retry-after` hint in the error text is honoured as a floor.
  - **Budget windows** are fixed and start with the first request that opens
    them (not clock-aligned), so a budget of N per hour does not need N
    requests on the hour. A request beyond the budget waits for the next
    window with a cancellable timer. A per-model `requestBudget` is a second,
    independent window on top of the Provider's.
  - **Per-model overrides** are keyed by model id under `limits.perModel`; a
    `PUT /api/providers/{id}/limits` is a merge in which `perModel` replaces
    the whole map, and an empty override (`{"m1": {}}`) means "no override". A
    per-model `concurrency`/`requestBudget` adds its own bucket, acquired
    before the Provider's, so **an override can only tighten** a Provider cap,
    never loosen it.
  - **Discovery for custom endpoints** is `GET <baseUrl>/models` and runs only
    when the Operator asks (`discoverModels: true` on create, or `POST
    /api/providers/{id}/discover`); a Provider created with typed model ids
    never touches the network. It reads `data`/`models`/array shapes and
    `context_length`/`max_completion_tokens`/`name` when the endpoint states
    them. A failed discovery is `400 discovery_failed` and leaves no record and
    no key behind. A later discovery refreshes discovered values, keeps models
    the endpoint no longer lists (`kept`), and never overrides a pinned field.
    The one network stub in the tests is a loopback `http.server` in
    `test/providers-api.test.ts`.
  - **Order of the launch checks**: Provider configured → model exists → API
    key present. A typed model the Provider does not have therefore reports the
    model (`400 unsupported_model`, listing the models it has), and a Provider
    that is there with no key reports `400 provider_not_configured`.
  - **`queued`** covers a wait for a slot, a budget window **and** a backoff;
    an Agent parked at the pause gate is not `queued` (it stays `working`).
    `AgentStatus` gained `queued` between `idle` and `working`; no existing
    field changed meaning.
  - **The launch form** keeps `launch-model` as an `<input list>` combobox
    (whose value is the full `<provider>/<model>` string) and adds
    `launch-provider` as a `<select>`. A `<select>` for the model would be
    tidier, but the faux Provider has no model list to choose from and the
    existing browser tests fill the model field; a combobox keeps both working
    while still offering the API's models as a dropdown.
  - **`DELETE /api/providers/{id}` answers `204`** with no body (the first
    DELETE in this API). `PUT /api/providers/{id}/models/{modelId}` is an
    upsert, so the same call adds a model and edits one.
  - **A retried request leaves no turn in the transcript**: the limits wrapper
    holds back the `start` event until content or a terminal event arrives,
    classifies a content-free failure and retries it. A real Provider that
    fails *after* content is not retried, and its error is forwarded as the
    answer.
  - **Fixed a 04 timer leak** found here: `abort()` and `giveFinalApproval()`
    raced `running.done` against an uncleared 15 s `setTimeout`, which kept the
    daemon alive for 15 s after SIGTERM (a test that aborted then stopped paid
    the helper's 5 s SIGKILL). `waitAtMost` now clears its timer.
  - **No new ADR**: ADR-0001 ("Provider concurrency limits and pause become a
    single in-process semaphore") and ADR-0002 are implemented as written; no
    binding decision changed, so the choices above are recorded here instead.

- **06:** the layered Sandbox store and one-shot on it. Decisions worth a
  human look:
  - **No new ADR.** ADR-0003's decisions stand, ticket 01's findings are
    implemented (host `fuse-overlayfs` primary; canonical kernel-format
    Checkpoints; Container uid 0 with FUSE; 500-Layer guard), and the extra
    rules (Conflict on ancestor/descendant paths, Notes, archive baseline,
    deterministic export) are recorded in `docs/v2/sandbox-store.md` and here.
  - **Checkpoint lifecycle.** Freezing resets the Overlay over its own
    Checkpoint (fresh empty upper), so every Checkpoint is a delta since the
    previous one and the worker keeps seeing its work; `submit:<round>` keys
    make freezing idempotent across a crash. Checkpoints are independent of
    their Overlay once frozen (`discardOverlay` keeps them; `flatten`/`archive`
    drop unintegrated ones).
  - **Opaque directories.** `fuse-overlayfs` marks every new directory opaque.
    On freeze, an opaque directory is recorded as `O` and given
    `user.overlay.opaque=y` only when the lower stack has that path; a directory
    absent from the lower stack is a plain `A` with no xattr. This matches
    kernel overlayfs and means two new sibling directories under an existing
    parent do not conflict on the parent. Other extended attributes are not
    carried into Checkpoints. Writing the xattr needs `setfattr` or `python3`
    (this host uses `python3`); without either, opaque-over-existing fails with
    a clear `xattr_unavailable` error while new directories still freeze.
  - **Conflict rule** is `a === b` or one path is an ancestor of the other
    (with a `/` boundary). It covers modified-vs-deleted, deleted/opaque
    directory vs anything under it and file→directory type changes with one
    rule. Conservative: two branches that both create the same new directory
    path conflict, and a directory's mode change conflicts with a change under
    it. `paths` is the sorted union of the conflicting paths from both sides;
    a Checkpoint whose base is no longer a prefix of the stack is a Conflict
    naming its changed paths. `integrate(..., { exclude })` exists but nothing
    passes Cache paths or `.gitignore` yet (08/21).
  - **Reviewer `/sandbox` is no longer read-only**: it is a fresh Review view
    whose writes succeed, are visible in that round's view, and are discarded
    with it. The T03 e2e assertions were replaced by at least as strong ones
    (tamper visible inside the view; worker's next edit still sees its own
    file; round 2's reviewer sees the worker's fix; final flattened Layer has
    no reviewer file; Checkpoint manifest unchanged). Notes are `/notes`
    (persistent, deleted on acceptance, never in a Layer, no mount for the
    worker, confinement in `resolveAgentPath`). Shared `/scratch` stays.
  - **Containers are recreated when their view changes** (`ManagedContainer`):
    worker before each Checkpoint (the store remounts the Overlay view),
    reviewer per round (new fresh view path). Same deterministic names/labels;
    an idle worker during `awaiting_final_approval` has no running Container
    (ticket 12 may keep one stopped instead).
  - **Recovery** runs `cleanupOrphanViews` at `Factory.recover()` start:
    unmounts FUSE mounts under the data dir, kills stray `fuse-overlayfs`,
    removes `views/` and `tmp/`, removes Overlays (and unintegrated Checkpoints)
    of Sessions it does not resume, keeps Overlay uppers of resumed Sessions.
    `Factory.close()` unmounts views but keeps Overlay uppers. `store.json`
    resets a pending Overlay reset on reopen; a Layer dir without a record is
    garbage-collected (recorded Checkpoints are never GC'd implicitly).
  - **Store layout** keeps the existing per-Session path
    (`<home>/sessions/<id>/sandbox/`), now a store directory; metadata is one
    atomic `store.json`; Layer trees are `layers/<id>/tree`; views/overlays
    under `views/`, `overlays/`; Notes under `notes/`. Extra methods beyond
    the nine: `openNotes`/`deleteNotes`, `discardView`, `discardOverlay`,
    `close`, `verifyLayer(s)`, `stack`, `getLayer`, `checkpointInfo`.
  - **Baselines in the interface**: `create` only `empty` (clone/host-path/
    archive throw `unsupported_source` naming 07); `export` is a deterministic
    ustar+PAX tar under `exports/` with no import/download yet (07);
    `scanGitHazards` runs host `git` against a throw-away view (unpushed =
    `git log --branches --tags --not --remotes`, so stash internals are not
    reported as commits; local-only = local branch with no same-named remote
    branch); `archive` drops Layers/Overlays/views/Notes/tmp and keeps
    `exports/` + the archive record (14 adds delete/purge/caches/scratch).
  - **T05 cleanups adopted:** `Semaphore#grantNext` now grants every waiting
    request a raised limit allows (unit test added); the PROGRESS 05 demo
    numbers are corrected (300 → 600 → 1200 ms); `api.md` now says the faux
    Provider is a seeded record.

- **07:** Sandbox sources, Import roots, uploads and export. Decisions worth a
  human look:
  - **No new ADR.** ADR-0003's interface already names `create(source)` and the
    four sources, and the SPEC's "Sources" line is implemented as written;
    details are in `docs/v2/sandbox-store.md` → "Sources" and
    `docs/v2/api.md`.
  - **Import roots are settings records, not a new table** (`settings` key
    `sandbox.importRoots`, a JSON array), so `SCHEMA_VERSION` stays 4 — no
    migration was needed. A root must be an absolute path to an existing
    directory, no directory may be listed twice, and roots are stored as their
    resolved real paths (a symlinked root comes back resolved); anything else is
    `400 invalid_import_root` and nothing is stored. Containment is checked
    twice: lexically (so an outside path that does not exist is still
    `import_root_denied`, not "missing") and after `realpath` (so a symlink in
    the path that leads outside is refused). Roots are read from SQLite at
    every launch, so a change applies to the next launch without a restart.
  - **A `..` component in a host path is refused outright**, even when the
    normalized path would land inside a root (`/roots/a/../a` is denied).
    Containment is component-wise: `/roots/a` does not admit `/roots/ab`.
  - **Symlink policy for `host-path`:** a symlink inside the copied tree is
    copied as a symlink when its target stays inside the copied tree; an
    absolute target, or a relative one that leaves the tree, refuses the whole
    import (`import_root_denied`) — never followed, never silently dropped.
    Files keep `mode & 0o777`; directories keep theirs with `| 0o700` so the
    Layer stays usable; fifos, sockets, devices and `.wh.` names are
    `unsupported_entry`.
  - **Archive transport:** `POST /api/uploads` takes the **raw bytes**
    (`application/octet-stream`, `?name=` for display only, ≤ 32 MiB → `413`)
    and returns `{ id, name, bytes, sha256, createdAt }`; the launch request
    then names the id (`{ kind: "archive", upload }`). The upload is stored at
    `<home>/uploads/<id>.tar`, consumed (deleted) by the launch that uses it and
    kept when the launch fails. Extraction is pure TypeScript in
    `src/sandbox/tar.ts` (`extractTarFile`, no `tar` binary): ustar + PAX + GNU
    long names + gzip; caps **32 MiB** archive, **20 000** entries, **256 MiB**
    declared content, decompressed stream ≤ content + 16 MiB; absolute paths,
    `..`, `.wh.` names, writing through a symlink, escaping symlinks/hard
    links, duplicate file entries, devices/fifos/unknown types and corrupt or
    truncated archives are refused. Hard links inside an archive stay hard links
    when their target was extracted before them.
  - **Clone:** `git clone --quiet --no-local [--branch <b>] -- <url> <tree>` in
    a clean environment (see the notes above), 60 s timeout, no hook of the
    cloned repository, no host git config, a URL that starts with `-` or a
    remote-helper URL (`ext::…`) refused, `.git` kept. Credentials are ticket
    30's: the `SourceOptions.credentials` seam is documented and unused. Tests
    use local paths and `file://` only — no network.
  - **The source fills Layer 0 before the Session is recorded**, so a bad
    source is a `400` on the launch and leaves no Session, Sandbox or upload
    behind; `Session` gained no `source` field (a gap for 30/31, noted above).
  - **Export:** `GET /api/sessions/{id}/export` →
    `application/x-tar`, `Content-Disposition: attachment;
    filename="pat-a-mat-<id>.tar"`, `X-Export-Sha256`; the content is the
    current Layer stack (a completed Session's flattened Sandbox; a running
    Session's stack so far — an Agent's uncommitted Overlay work is **not** in
    it); an archived Sandbox is `409 invalid_state`, an unknown Session `404`.
    Every download writes a new `exports/export-NNNN.tar` with identical bytes
    (deterministic), which ticket 14 prunes. The export holds only Sandbox
    content: the round-trip test asserts the prompt canary, transcripts, Notes
    and `store.json` are not in it.
  - **Dashboard:** a new `#/settings` page with the Import roots editor; the
    launch form gained a source selector (all four) with per-source fields and
    a prompt-file input (browser-side read into the prompt field — nothing is
    uploaded for a prompt); the Session page gained `export-session`.
    `launch-prompt`/`launch-provider`/`launch-model` are unchanged, so the
    existing browser tests pass unmodified.
  - **A real UI bug fixed on the way:** `SettingsView` ignores a settings GET
    that lands after the Operator started typing (a `useRef` flag) — the first
    browser run lost the typed root to the initial load.

- **08:** Environments, Cache paths, harness helpers and nested Podman. Decisions
  worth a human look:
  - **No new ADR.** ADR-0003's decisions stand (immutable Layers, copy-on-write
    Overlays, fast-forward-only Integration); the two things this ticket adds
    to the architecture are recorded in `docs/v2/sandbox-store.md` and
    `docs/v2/api.md`: the **mount set** of a Container (`containerMounts`) and
    the **derived paths** of a Sandbox (`SandboxStoreOptions.derivedPaths`). If
    the human wants the nested-Podman capability set binding as an ADR (it is
    security-relevant), promote `docs/v2/api.md` → "Nested rootless Podman".
  - **Nested Podman works on this host, without `--privileged`.** The flag adds
    `--device /dev/fuse --security-opt unmask=ALL --cap-add SYS_ADMIN --cap-add
    NET_ADMIN` and a read-only `containers.conf` drop-in with `cgroups =
    "disabled"`. `HostConfig.Privileged` is false and asserted; the two
    capabilities exist only inside the Container's user namespace (no host
    socket, no extra device beyond `/dev/fuse`). This is more than the SPEC's
    sentence ("needs user namespaces and `/dev/fuse`") — the extra flags are
    what the kernel and netavark demanded on this host, each recorded with its
    error message. **`SYS_ADMIN` + `NET_ADMIN` inside a userns is a real
    widening of what an Environment with the flag on can do**; it is off by
    default and the flag is per Environment.
  - **A nested-Podman Environment image must contain `podman`, `fuse-overlayfs`
    and `nftables`.** The Factory cannot add them to an image; the test's
    Environment is `FROM localhost/pat-a-mat/nested-base:1`, a Debian image the
    run's global setup builds once (no network in the test itself; the inner
    `hello-world` image is saved into that base image and loaded with `podman
    load`, so `npm test` never pulls during the nested test).
  - **Cache path syntax:** a path inside the Sandbox view, `/sandbox/target` or
    the same relative to it, stored as `/sandbox/<path>`; no `/sandbox` itself,
    no `..`, nothing outside `/sandbox`, no duplicates, no nesting, at most 20.
    Cache directories live at `<home>/sessions/<id>/caches/shared/c<i>` (the
    Session's shared cache = the Overlay's lower layer) and
    `.../caches/agents/<slot>/c<i>/{upper,work,view}` — outside the Sandbox
    store, so `usage()`, Checkpoints, flatten and export never see them.
  - **The mount point is the tricky part.** Podman creates a missing bind-mount
    destination inside the Sandbox view (the Overlay upper), so the Factory
    creates the mount points itself before the Container starts and the store
    treats Cache paths as **derived paths**: skipped by `detectChanges`,
    `copyDeltaTree`, `copyMergedView` and the `integrate` `exclude` predicate.
    A directory that also holds real files is still a change (only empty
    ancestors of a Cache path are skipped).
  - **Harness helpers meet the spec's "static ripgrep" with no deviation, and
    there is no glibc assumption:** `@vscode/ripgrep@1.18.0` ships a
    **statically linked (static-PIE)** ripgrep 15 inside its npm platform
    packages (no postinstall, no GitHub download, nothing fetched at test time).
    A static binary needs no libc, so it also starts in a musl/Alpine image; and
    because the `grep` tool probes by **running** `rg --version` rather than
    with `command -v`, any image where it still cannot start falls back to the
    daemon-side walker — both paths are tested, the fallback through
    `PAT_A_MAT_HELPERS=none` (a documented seam, like
    `PAT_A_MAT_XATTR_HELPER`). The helper directory is read-only, first on
    `PATH` (`CONTAINER_PATH` replaces the image's own `PATH`, which is why it
    lists the standard directories), with a `/etc/profile.d` drop-in because
    `bash -l` rebuilds `PATH`.
  - **Image naming and tagging:** `localhost/pat-a-mat/env:<sha256(dockerfile)[0:12]>`
    — the content hash alone, not per Environment id, so two Environments with
    the same Dockerfile share one image (and editing back to an old Dockerfile
    reuses that image). The brief's example `pat-a-mat-env-<id>:<hash12>` would
    have duplicated identical images; the hash-only tag is the smaller choice
    and matches "tagged by the hash of their content".
  - **Build transport:** `POST /api/environments/{id}/build` streams
    `text/plain` (chunked) while `podman build --progress=plain` runs; the
    outcome is read from the record (`built`, `image`, `buildError`), not from
    status codes — a failed build is a `200` whose log ends with the failure.
    `POST /api/environments` keeps the Dockerfile in a plain file
    (`<home>/environments/<id>/Dockerfile`, following the SPEC's storage
    decision) and the rest in SQLite.
  - **Default Environment policy:** seeded on start, `builtIn: true`, editable
    but not deletable, and the only Environment **built on demand at launch**
    (ticket 03's behaviour, which the test global setup and several existing
    tests depend on). Every other Environment must be built first
    (`400 environment_not_built`).
  - **Delete policy:** refuse while a Session that is not over runs in it
    (`409 invalid_state`), otherwise delete the record and the Dockerfile and
    **keep the image** (ticket 14 prunes unused images). A finished Session is
    unaffected; its `image` field still names the image it ran in.
  - **The Database schema version is 5** (an `environments` table, plus
    `sessions.environment` and `sessions.image`); `Session` grew two fields,
    documented in `api.md`.
  - **Not built (out of scope / later):** per-Slot Environments (18), pruning
    Environment images and cache directories (14), restricting network per
    Environment (Out of Scope).

- **22 (read before 26–29, 32, 31, 33, R2 and anything that adds a Workflow with a review loop, spawns Subagents, or touches pauses, the inbox or the launch form; the API is `docs/v2/api.md` → "Tree limits and the token budget (ticket 22)", the author's guide `docs/v2/workflows.md` → "Tree limits and the token budget (ticket 22)"):**
  - **Where the code is.** `src/sessions/limits.ts` (`defaultSessionLimits`, `resolveSessionLimits`, `resolveTokenBudget`, `normalizeSessionLimits`, `subagentLimitRefusal`, `childDepthOf`, `reviewRejectionLimitMessage`, the counting rules in the module comment), `src/schema.ts` (`SessionLimits`, `SessionLimitsRequest`, `SetTokenBudgetRequest`, `DEFAULT_SESSION_LIMITS`, the `MIN_*`/`MAX_*` bounds, `PauseReason` += `review_limit`, `BLOCKING_PAUSE_REASONS`, `Session.limits`, `Session.tokenBudget`, `LaunchSessionRequest.limits`/`.tokenBudget`), `src/daemon/store.ts` (migration **17**, `SCHEMA_VERSION` 17, `sessions.limits`, `sessions.token_budget`, `SessionRow.limits`/`.tokenBudget`, `NewSession.limits`/`.tokenBudget`, `setSessionTokenBudget`, `parseSessionLimits`), `src/sessions/manager.ts` (`Factory.launch` resolves the limits and the budget **before** `#resolveBindings`, `#limitsOf`, `#subagentLimitRefusal`, `#validateSubagentProposal(running, scope, params, context)` checks the limits once per call at `context.index === 0`, `#runSubagents`'s second-line check, `#blockForReviewLimit`, `Factory.setTokenBudget`, `#checkTokenBudget` called from `recordUsage`, `resume()` refusing a `token_budget` block, `RunScope.replayedHandoff`), `src/workflows/engine.ts` (`WorkflowEngineHost.subagentId`, `WorkflowEngineHost.reviewRejectionLimit`, the rejection counter in `runWorkflow`, `isReviewRejection`), `src/workflows/types.ts` (`WorkflowHost.limits`, `SubagentProposalContext`, `validateSubagentProposal(params, context?)`), `src/sessions/control-tools.ts` (`ControlToolSpec.reviewRejection`), `src/notifications/content.ts` (`blockReasonText` for `review_limit`, `blockedItemAdvice`, `NotificationSubject.detail`), `src/notifications/service.ts` (`RaiseNotificationInput.detail`), `src/daemon/server.ts` (`PUT /api/sessions/{id}/budget`), `web/src/api.ts` (`SessionLimits`, `SessionLimitsRequest`, `Session.limits`/`.tokenBudget`, `setTokenBudget`), `web/src/views/SessionsView.tsx` (the advanced options), `web/src/views/SessionView.tsx` (the Limits and budget section, the raise-budget form, `blockedNote`), `web/src/views/SessionControls.tsx`, `web/src/styles.css`.
  - **The model.** `null` = unlimited, a positive whole number = a cap, omitted at launch = the daemon's default (`maxDepth` 6, `maxConcurrentActiveAgents` 16, `maxTotalSpawned` `null`, `maxReviewRejections` `null`). `Session.limits` is the effective set. An invalid value is `400 invalid_request` **before** anything exists (no Session row, no Sandbox directory, no consumed upload). The tree limits are fixed at launch; only `tokenBudget` can be changed (`PUT /api/sessions/{id}/budget`).
  - **The counting rules** (all four are in `limits.ts`'s module comment and api.md, and the code reads them from there): depth 0 = the Session's own run, `Subagent.depth` = parent + 1; concurrent active Agents = Agents of the Session with status `working` or `queued` across the tree **minus the proposing run's own Agents** plus one per proposed Subagent; total spawned = `running.subagents.length` (every level) plus the proposal; review rejections = accepted `reviewRejection` control-tool calls of **one Workflow run**.
  - **For a new Workflow that spawns Subagents:** call `host.validateSubagentProposal(child, { index, batchSize })` for each child of a batch, as the multi-task `validate` does. The limits are then a `Correction:` the orchestrator can act on and nothing is created. `#runSubagents` is the second line (`FactoryError(400, "limit_exceeded")`, which fails that Session) for a Workflow that spawns without validating — the tests pin it with a small custom Workflow.
  - **For a new Workflow with a review loop:** mark the reviewer's rejecting tools `reviewRejection: true` in its `ControlToolSpec`s, and make its own per-loop round guard defer to the Session's limit: `if (host.limits.maxReviewRejections === null && …) throw …` (all three built-ins do). Then the engine's cap is the Operator's limit and there are never two limits fighting.
  - **For 26–29 (compaction):** a compaction call's usage counts towards the Session's token budget automatically **if** it goes through `Factory.recordUsage` with a durable `requestKey` (as ticket 13's note says): `#checkTokenBudget` runs inside `recordUsage`, after the row is written, and only when the row is new. Nothing else to call. A compaction conversation opened through `AgentRuntime.open` needs its own `onMessage` → `recordUsage`; then the budget blocks a Session whose compaction pushed it over, exactly like an Agent's response.
  - **For 32/33 (planner, running an epic):** a planner Workflow gets the limits for free at `propose_subagent` (nothing to add); if the planner's issues are not Subagents, `host.limits` is still readable. For an epic that runs one Subagent per issue, the defaults (depth 6, 16 concurrent, unlimited total) are the Operator's to tighten; `maxTotalSpawned` is the one to watch for a 50-issue epic.
  - **For 30/31 (Projects, GitHub):** a Project's default limits and token budget should go into `Factory.launch` in front of `resolveSessionLimits` / `resolveTokenBudget` (the launch's own values win). The `pr_ready`/`@mention` paths that launch Sessions themselves must not bypass the launch's validation — `Factory.launch` is the one place that resolves them.
  - **For 16 (CLI):** no flags exist for these yet (listed under "Deliberately not here yet" in api.md): `launch` could take `--max-depth`, `--max-active`, `--max-total`, `--max-review-rejections`, `--token-budget` (one `CliOption` each in `src/cli/spec.ts`, `null` spelled `unlimited`), and a `budget` command would be a `PUT /api/sessions/{id}/budget` call. `--json` already prints `limits` and `tokenBudget` on the Session. Codes to print: `invalid_request` (a bad value), `invalid_state` (a terminal Session, or a resume of a budget-blocked one), `limit_exceeded`.
  - **For 11/R2 (Dashboard):** test ids are in api.md ("Schema, files and tests"). The launch form's advanced options are a collapsed `<details data-testid="launch-advanced">`; the existing launch fields and their test ids are unchanged, and the browser tests that fill only prompt/model still pass. `SessionView` has a new `sessionEvents` ref: a REST answer (`setTokenBudget`) is applied only if no `session` event arrived while it was in flight — without that, the PUT's body (an older snapshot) overwrote the newer event state and the page went back a step. That pattern is worth copying for any new "apply the response" control on a live page.
  - **Gotchas:** (1) The budget check runs **inside** `recordUsage`, synchronously, so the block is in place before the transition that follows: a Session blocked at its last gain can still go on to `awaiting_final_approval` (and complete, clearing the pause) — the notification was raised at the crossing. (2) While a Session is `awaiting_final_approval` the derived inbox shows the **approval** item only (`inbox()` `continue`s), so an e2e that wants the `blocked:<id>` item must block the Session while it is in a working state (a reviewer's rejection or a second round is the easy way). (3) A faux turn with no scripted `usage` reports pi-ai's estimate for the whole prompt — thousands of tokens — which blows a small test budget; script `usage` on every turn of a budget test. (4) `Notification` (the API shape) has no `recipients` and no `dedupeKey`; assert on the mail file and on `id`/`message`. (5) The blocked email's "Why it is blocked" section shows `NotificationSubject.detail` then `(reason)` — for `token_budget` and `review_limit` the Factory passes the numbers there (`detail`), the disk guard still shows `disk_guard`. (6) Notifications list newest first. (7) A failed test that leaves a daemon running hangs the whole file: in an e2e whose `home` lives inside the test's temp dir, stop the daemon, remove the home (unmounting views) and remove the temp dir in **one** `t.after` hook, in that order — a separate hook for the temp dir hits the mounted Sandbox view and hangs the file. (8) `session.status` for a review-limit block is the state the rejection moved the run to (`worker_working`), not a new status. (9) `PauseReason` gained `review_limit`; the web type in `web/src/api.ts` mirrors it.
  - **Tests added (27):** `test/tree-limits.test.ts` (23: the resolver and its refusals, the three boundary tables with their unlimited cases, the engine's rejection counter for a root run and for a Subagent's run, the Workflow guard deferring to the limit, the `reviewRejection` marks, a launch's validation with nothing created, `maxDepth` 1 vs unlimited through a real in-process Factory with a nested multi-task child, `maxTotalSpawned` 1 vs unlimited, `maxConcurrentActiveAgents` 1 vs unlimited, limits surviving a restart and still enforced, the budget block/notify/raise/finish, crossing a raised budget again, the omitted budget never blocking, the idempotence of two usage records, the budget pause across a restart, the review-rejection block and resume, a Subagent's run failing at the cap, the replay not re-blocking, the spawn-point check), `test/tree-limits-e2e.test.ts` (3, real daemon + rootless Podman: the launch's `400`s with no Session left, the full budget e2e — block, inbox item, email to the Session's recipients, no further request, crash + restart, `409` on resume, raise, complete — and crossing a raised budget again beside a Session with no budget), `test/dashboard-limits.test.ts` (1 Playwright: the advanced options, the Session page's limits, budget, tokens used, blocked reason, and the raise-budget control through to completion). Existing tests adapted, honestly and additively: `test/usage-cost.test.ts` `SCHEMA_VERSION` 16 → 17; `test/events-hub.test.ts` `sessionOf` += `limits`, `tokenBudget`; the fake hosts of `test/multi-task.test.ts`, `test/planned-one-shot.test.ts`, `test/workflow-engine.test.ts`, `test/parallel-subagents.test.ts` += `limits` (and their engine hosts += `subagentId`, `reviewRejectionLimit`). No assertion was weakened.
  - **Timings:** 467 tests (440 existing + 27 new). Full `npm test` with `--test-concurrency=2` and `TMPDIR=/dev/shm/tmp` (the root filesystem had 60 GiB free, so `TMPDIR` was not forced this time but kept for the host: `/dev/shm` is 62 GiB): four green runs — **467/467 in 203.0 s, 208.8 s, 205.9 s and 212.1 s** at load 1.0–1.3, the last two on the submitted tree (the 21 commit's runs were 202.7 s and 202.4 s at load 1.4–3.3, so the 27 new tests add roughly nothing measurable: `tree-limits.test.ts` 5 s, `tree-limits-e2e.test.ts` 3 s, `dashboard-limits.test.ts` 1 s). `cd v1 && npm test` 229; glossary, `--noUnusedLocals` (both projects) and the export scan clean; `node scripts/v2/smoke-run.mjs` passes unchanged; no Containers, images, FUSE mounts, temp directories or daemon processes left after any run.

- **R1:** the Milestone 1 review. Decisions that change behaviour, and what is
  left for the human to judge:
  - **A fourth event view, `inbox` (new ADR-0006).** Ticket 15 broadcast
    `notification` (and ticket 14 `notice`) events to *every* subscription of
    every view. That broke ticket 11's per-view isolation and the first
    sentence of ADR-0005: a connection subscribed to one Session's transcript
    received a notification naming another Session (and its title). Protocol
    change, so a new ADR: notifications and owner notices now reach an `inbox`
    subscription only, and the Dashboard's shell subscribes to `inbox` beside
    the view of the page it is showing (the badge, the banner and the browser
    notifications keep working on every page). **The suite's isolation
    assertions got stronger, not weaker**: the raw-frame checks in
    `test/events-websocket.test.ts` no longer exempt anything, and a new
    `inbox` subscriber proves the notifications still arrive.
  - **A test-only cap on the disk guard's threshold.** The suite failed
    wholesale whenever the host's temp filesystem had less than the guard's
    default 10 GiB free (`409 disk_guard_active` on every launch; ticket 17
    lost three runs and one to ENOSPC). `PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES`
    (1 MiB, set by `test/helpers/daemon.ts`) caps the threshold the guard
    compares against, for a daemon using the **real** probe only. The Setting,
    `GET /api/settings`, `GET /api/storage`'s `guard.thresholdBytes` and the
    `409` message still report the Operator's threshold (10 GiB by default),
    the cap can only lower it and disables nothing, and a Factory handed a
    **fake probe** is never capped. A production daemon never sets the
    variable. Documented in `docs/v2/api.md` → "The disk guard" and in the
    README's Test section.
  - **Waits and timeouts in the tests.** `waitFor`/`waitForStatus` 60 s → 120 s,
    the daemon's start-up bound 20 s → 60 s (`startDaemonProcess`; ticket 16
    lost a run of 15 tests to it at load 8.7), `until` in
    `test/idle-monitor.test.ts` 3 s → 10 s, `waitForQueued` 45 s → 90 s
    (`test/provider-limits.test.ts`), and one fixed `settle(1_000)` before a
    positive assertion became a wait for the Container's process to be gone.
    Every one of them polls a condition; the deadline only decides how long a
    stuck test waits. No assertion was weakened, and no test was deleted.
    Before/after flakiness is in the acceptance demo below.
  - **`daemon.close()` removes only its own running marker.** It removed
    `<home>/daemon.running` unconditionally, which would hide a second daemon's
    crash on the same data directory. `removeRunningMarker(file, ours)`
    compares pid and startedAt; a unit test covers it.
  - **Dead code removed** (nothing referenced anywhere in src, web, tests,
    scripts or docs, and nothing named as a seam in any note for 18–34):
    `FIRST_EVENT_SEQ`, `DEFAULT_ENVIRONMENT_NAME`, `notificationSubjectOf`,
    `sessionIdOfItem`, `APPROVAL_ITEM_PREFIX`, `BLOCKED_ITEM_PREFIX`,
    `NOTICE_ITEM_PREFIX`, `NOTIFICATION_ID_PREFIX`, `resetFuseMechanism`,
    `redactorOf`, `SETUP_STEP_IDS`, and the unused imports and local
    `tsc --noUnusedLocals` reported. A second pass (the review's follow-up)
    removed what the first pass had orphaned or missed: `isApprovalItemId` and
    `isBlockedItemId` (used only by the removed `sessionIdOfItem`),
    `metadataOfDiscovered` (`src/providers/discovery.ts`), `fetchNotifications`
    (`web/src/api.ts` — the Dashboard uses `fetchInbox`) and the
    `Notification` import left behind in `src/notifications/content.ts`.
    **After both passes, `npx tsc -p tsconfig.json --noEmit --noUnusedLocals`
    and the same for `web/tsconfig.json` print nothing, and a reference scan of
    src, web/src, bin, scripts and test finds no exported symbol referenced
    nowhere.** That pair of commands is the cheap way to repeat the sweep in
    R2. `tsc --noUnusedLocals` alone does **not** find an exported symbol
    nothing imports (it is not an error in TypeScript), so run the scan too.
    **No file was removed and no seam the later tickets' notes name was
    touched** (checked against the notes for 18–34: the seams are `Factory`,
    the store, `AgentRuntime`, `resolveModel`/`ProviderLimiter`,
    `SessionCaches`, `IdleMonitor.wake`, `TranscriptWriter`, `EventHub`, the
    CLI command table and `TaskTree`).
  - **The provider/model mapping for `faux`** is unchanged; `docs/v2/api.md`
    and the README were corrected where they had drifted (the Dashboard's page
    list, the removed cost/disk placeholders, the retention actions, the
    `help` command, the test-knob paragraph). One phrase in ADR-0003 named the
    v1 advisor's copy of the workspace with a term the glossary avoids; it was
    reworded to "a single copy for one advisor". No decision changed.
  - **No new features were built in R1**, per the brief. Things the review
    found that would be features are in the M1 summary's "revisit" list.

- **18:** Agent definitions, Slots and the generic Workflow engine (ADR-0007). Choices the ticket left open or that the spec did not specify:
  - **An Agent definition's file layout.** `<home>/agent-definitions/<id>.md`, id `[a-z0-9][a-z0-9-]{0,63}` (one safe path segment, no `..`; derived from the name when a create names none, `-2`, `-3`... on collision). Frontmatter keys: `name`, `role`, `skills`, `allowedTools`, `model`, `environment`; the Markdown body (trimmed, required, ≤ 200 000 chars) is the system prompt. The parser is a small **strict** frontmatter subset (scalars, quoted scalars, flow lists `[a, b]`, block lists `- item`; no nested structures) with `file: line N:` errors; no YAML dependency was added. Serializer writes canonical block lists. A malformed file is reported in `GET /api/agent-definitions`'s `problems` (with file and line), never crashes start-up; reading/binding it is `400 invalid_agent_definition`; `PUT` and `POST .../reset` repair it.
  - **Bundled seeding and edit/delete policy.** The five bundled definitions (`worker`, `reviewer`, `orchestrator`, `planner`, `integration-worker`) are seeded on every start when their file is **missing**; an existing file (edited, hand-written or malformed) is never overwritten. A bundled definition is editable and reset (`POST /api/agent-definitions/{id}/reset`), and **cannot be deleted** (`409 bundled_definition`); `bundled` is true by id, so a hand-edited bundled file stays bundled (and resetting repairs it). Custom definitions: create (optional explicit `id`, `409 already_exists`), full-replace `PUT`, `DELETE` (204). Deleting a bundled definition would be undone by the next start anyway, hence the refusal.
  - **`allowedTools` semantics.** It lists the **generic** tools (`bash`, `read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `read_image`). Omitted in a file ⇒ every generic tool; an explicit `[]` ⇒ no generic tool. The API always reports the effective list. The Workflow's control tools are **not** listed there and are always bound to every Agent of the Session (an illegal call returns a `Correction:`). `allowedTools` is fixed at launch in `Session.bindings` and cannot be overridden per binding.
  - **Engine API shape (ADR-0007).** `WorkflowDefinition<D>` = slots + controlTools + defaultBindings + initialState + initialData + states; three state kinds (`agent`, `final-approval`, `terminal`); a transition is a function that mutates the Workflow's data, calls idempotent effects on `host` and returns the next state's id. `runWorkflow(workflow, host, data)` is the loop (`src/workflows/engine.ts`); the Factory implements `WorkflowEngineHost` (`#workflowHost`). **A state's id is the Session status** (no second state column): the status is the persisted state. Effects available to a Workflow: `checkpoint`, `integrate`, `deleteNotes`, `installSkill`, `skillLookup`, `validateSkillProposal`, `log`. `FactoryOptions.workflows` is a test seam that registers extra Workflows beside the built-ins (the daemon never passes it); `WorkflowName` in the schema still lists only the built-ins (`one-shot`), so the CLI's `--workflow` check and the API agree.
  - **Persistence and recovery.** Store schema version **13** adds `sessions.bindings` (JSON array of resolved bindings: `slot, role, definition, model, environment, image, skills, allowedTools`). Recovery replays the state machine from its initial state (as before, generalized): a phase whose handoff is in the transcript is answered from it with no view opened and no model request, transitions rebuild the Workflow's data, effects repeat idempotently. A pre-ticket-18 Session row (empty bindings) gets the Workflow's default bindings plus its recorded model/environment. One existing recovery bug was fixed on the way: a failed/aborted assistant turn recorded at the end of a transcript (e.g. a graceful shutdown mid-stream) is now left out of the replayed model context, because pi refuses to continue from an assistant failure (it stays in the transcript for the record).
  - **One-shot state/purpose mapping.** Unchanged: `worker_working` (purpose `task` / `changes-requested` / `skill-approved` / `skill-rejected`), `reviewer_reviewing` (`review`), `reviewer_skill_review` (`skill-review`), `awaiting_final_approval`, terminal `completed` / `failed` / `aborted`; the six control tools, their arguments and accepted texts, the correction/nudge wording, the transcript entries and the skill-proposal flow are byte-for-byte the old ones (the worker's and reviewer's system prompts moved from `src/sessions/one-shot.ts` into the bundled `worker`/`reviewer` definitions with the worker's text unchanged and the reviewer's extended with the ported doctrine).
  - **The ported advisor doctrine (the bundled `reviewer` body).** Kept from v1: independent verification; adversarial where it matters; attack weak assumptions; the task's requirements are the floor, not the definition of done; required changes block acceptance and non-blocking advice goes in the feedback. Replaced: v1's "copy the workspace to reproduce" becomes the v2 mechanism — each review round mounts a fresh review view of the Checkpoint (writes vanish), and the reviewer keeps what it verified, how and why in a persistent Notes directory (`/notes`, deleted on acceptance). The bundled `worker` is the old worker prompt verbatim; `orchestrator`, `planner` and `integration-worker` are new prompts (only `worker`/`reviewer` are exercised by one-shot; the others are ready for tickets 20/21/32).
  - **Binding defaults and precedence.** Per Slot: `definition` = binding, else the Workflow's default binding, else `400 missing_slot_binding`; `model` = binding, else definition default, else launch `model`; `environment` = binding, else definition default, else launch `environment`; `skills` = launch `skills` (every Slot) + binding `skills` (which replace the definition's `skills` default). The Session installs the union into `/skills`; each Agent's prompt lists its own Slot's skills (plus Session-level/runtime ones). `Session.bindings` is the resolved array; `Session.environment`/`image` remain the first Slot's (backwards compatible); `Session.model` stays the launch's model while each Agent's `model` is its effective one. An unknown key in `bindings` is `400 invalid_request` ("unknown Slot"); an unknown/corrupt definition `400 unknown_agent_definition` / `invalid_agent_definition`; a wrong Role `400 role_mismatch`. **All binding checks run before any Session, Sandbox, consumed upload, `/skills` copy or Container exists.**
  - **Prompt fixed at launch.** The Agent's system prompt (`definition.body` + `## Environment` + `## Skills`) is recorded as the transcript's first entry when the Session starts; a recovered Session reuses that entry, so editing (or deleting) the definition afterwards affects later Sessions only. A definition file that is valid but names an unknown skill/model/Environment is refused at launch with that field's usual 4xx (`unknown_skill`, `provider_not_configured`/`unsupported_model`, `unknown_environment`) — never silently ignored.
  - **API and Dashboard additions.** `GET/POST /api/agent-definitions`, `GET/PUT/DELETE /api/agent-definitions/{id}`, `POST /api/agent-definitions/{id}/reset`, `GET /api/workflows` (workflows are code; there is no route to create or edit one). New error codes: `invalid_agent_definition`, `unknown_agent_definition`, `role_mismatch`, `missing_slot_binding`, `not_bundled` (400) and `bundled_definition` (409). `Session` gained `bindings` (required; fixtures in `test/events-hub.test.ts` adapted) and `AgentRole` gained `orchestrator` and `planner`. Dashboard: `#/agents` page (`AgentsView`), `nav-agents`, launch-form workflow and per-Slot binding controls (test ids in the notes above). The new guide is `docs/v2/workflows.md`; `scripts/v2/check-glossary.sh` scans it too.
  - **What changed in existing tests:** `test/events-hub.test.ts`'s `sessionOf` fixture gained `bindings: []`, and `test/usage-cost.test.ts`'s schema-version pin moved from 12 to 13 (ticket 18 adds migration 13, `sessions.bindings`) with its comment naming the new migration. No other existing assertion changed or was weakened; the 347 existing tests pass as they were (plus `test/agent-definitions.test.ts`, `test/workflow-engine.test.ts`, `test/workflows-generic.test.ts`, `test/slot-bindings-e2e.test.ts`, `test/dashboard-agents.test.ts` — 21 new tests).


- **19:** the planned one-shot Workflow. Choices the ticket left open, in rough
  order of how much they would matter to change:
  - **The state ids (which are Session statuses).** `worker_planning`,
    `reviewer_plan_review`, `worker_task`, `reviewer_task_review`,
    `reviewer_amendment_review`; the one-shot's `awaiting_final_approval`,
    `completed`, `failed` and `aborted` are shared. The worker's Plan phase is
    **one state that loops**: `begin_plan` and `add_plan_tasks` each end a turn
    and the transition names `worker_planning` again, so "submitting the Plan in
    chunks" is several visits of one state (that is how the engine's one
    handoff per phase still lets a worker make an unbounded number of
    `add_plan_tasks` calls). The alternatives were a state per chunk (unbounded)
    or a non-control tool for chunks (control tools are the engine's only
    handoff).
  - **The control tools.** Eleven: `begin_plan {title, summary}`,
    `add_plan_tasks {tasks}`, `submit_plan {note?}`, `approve_plan {feedback}`,
    `request_plan_changes {feedback, required}`, `complete_task {taskId, summary,
    report, artifacts?}`, `approve_task {taskId, feedback, verification?}`,
    `request_task_changes {taskId, feedback, required}`,
    `propose_plan_amendment {reason, operations}`,
    `approve_amendment {note?}`, `reject_amendment {reason}`. The spec names the
    first three and `propose_plan_amendment`; the rest are named here. A
    rejected amendment is `reject_amendment` (not a second round of "request
    amendment changes"), and its `reason` is required. A review verdict always
    needs a feedback string; a request for changes also needs at least one
    required change.
  - **The task schema and the Plan.** A task is `{ id, title, description,
    acceptanceCriteria: [string], status }` — acceptance criteria as a **list of
    lines**, so a reviewer can check them one by one. `id` is
    `[A-Za-z0-9][A-Za-z0-9_-]{0,31}`, trimmed and validated (never rewritten).
    At most **20 tasks that are not done** (`MAX_PLAN_TASKS`), refused with the
    count it would make; `add_plan_tasks` and an `add` amendment that would
    exceed it are refused. A `done` or `removed` task does not count.
  - **`Session.plan`** (required field, `null` for the one-shot and until the
    first `begin_plan`): `{ version, status, title, summary, tasks }` with
    `status` ∈ `draft | in_review | changes_requested | approved` and a task
    status ∈ `pending | in_progress | done | removed`. `version` is 1 from
    `begin_plan` and +1 per approved amendment. A task becomes `done` only when
    the reviewer approves it; `complete_task` leaves it `in_progress`. A
    `removed` task **stays in the list** (marked), so the Session page shows what
    the amendment did. Store schema version **14** (`sessions.plan`). It is part
    of the Session record, so it rides the existing `session` WebSocket events —
    no new event kind.
  - **How a task completes.** `complete_task` freezes the worker's Overlay into
    a keyed Checkpoint (`task:<n>:<taskId>`), as the one-shot freezes
    `submit:<n>`; the reviewer reviews it in a fresh Review view plus its Notes.
    Only the lowest-index task that is not done and not removed may be
    completed; any other gets a `Correction:` and nothing changes. The worker's
    Overlay accumulates across tasks and every Checkpoint is integrated
    fast-forward once, when the last task is approved.
  - **The final-result path.** No `submit_result`: the last approved task's
    `complete_task` call is the Session's accepted result (it has the same
    `summary`/`report`/`artifacts` shape as `submit_result`, so the
    `final_approval_needed` and `session_finished` notifications and
    `acceptedResultFromTranscript` work unchanged), and the Plan is
    `Session.plan`. The Final-approval gate and the `autoApproveFinal` flag are
    exactly the one-shot's (with auto-approve the last `approve_task` goes
    straight to `completed`).
  - **Amendments.** `propose_plan_amendment {reason, operations}` where an
    operation is `{ op: "add" | "remove" | "modify", taskId, title?,
    description?, acceptanceCriteria? }` — one flat shape for all three ops
    (`taskId` is the new task's id for `add`), at least one operation, one
    operation per task. `add` **appends** at the end of the Plan (no insertion
    position); `remove` marks the task `removed`; `modify` replaces only the
    fields it names and must name at least one. Only tasks that are not done may
    be touched (`done` is refused); a proposed amendment changes nothing until
    the reviewer approves it.
  - **A rejected move changes nothing, ever.** All the Plan's rules are the
    state's `validate`, so a refusal is the binder's `Correction:` tool result:
    no transition, no `savePlan`, no Checkpoint, no reviewer round, no extra
    model request. `test/planned-one-shot-e2e.test.ts` asserts the Plan, the
    Checkpoint count and the Session's request count around both refusals.
  - **Loop limits.** `MAX_PLAN_ROUNDS` and `MAX_TASK_ROUNDS` are 25, like the
    one-shot's `MAX_REVIEW_ROUNDS`: past them the transition throws and the
    Session fails rather than looping for ever.
  - **New transcript purposes.** `plan`, `plan-review`, `task-review`,
    `amendment-review`; the worker's task phase reuses `task`. A state's purpose
    must be the same on every visit, and two states of one Slot must not share a
    legal tool (both rules are now in `docs/v2/workflows.md`), because recovery
    matches the purpose and counts the handoffs of a state's legal tools in the
    Slot's whole transcript.
  - **A new engine authoring rule.** `validateWorkflowDefinition` now refuses a
    terminal state whose outcome is `completed` but whose id is not
    `completed` (a state's id is the Session status, and a Session's terminal
    statuses are the schema's three). No existing Workflow was affected.
  - **Skill proposals are not part of the planned Workflow.** The ticket does
    not ask for them, so `propose_skill_install`/`reviewer_skill_review` stay
    the one-shot's; a planned Session gets the skills its launch and its Agent
    definitions give it. Recorded under "Deliberately not here yet" in `api.md`.
    If the human wants them, the one-shot's two states copy over unchanged.
  - **One fix outside the ticket's own scope, on the way:** `serve()` in
    `src/cli.ts` now installs its SIGTERM/SIGINT handlers **before**
    `await startDaemon(...)` (and stops the daemon as soon as it is up if a
    signal arrived while it was starting). Before, a SIGTERM that landed in the
    window between the `listening on` line and the handler registration killed
    the process with the default action: `test/disk-guard.test.ts`'s "a daemon
    with the guard loop running exits promptly on SIGTERM" failed that way on
    this loaded host (4 of 5 full runs at load 9–27), and a loop of 12
    start-then-SIGTERM pairs reproduced it 3 times. Behaviour, output and exit
    code are otherwise unchanged (`{ code: 0, signal: null }`); `test/daemon.test.ts`,
    `test/disk-guard.test.ts`, `test/cli.test.ts` and `test/service-install.test.ts`
    (41 tests) pass, and the loop is 0 of 12 after the change. Revert it if the
    human would rather it waited for R2 — it is three small edits in `serve()`.
  - **What changed in existing tests:** `test/events-hub.test.ts` `sessionOf`
    gained `plan: null`; `test/workflow-engine.test.ts`'s fake host gained a
    `savePlan` effect; `test/cli.test.ts`'s `WORKFLOW_NAMES` assertion now lists
    both Workflows; `test/agent-definitions.test.ts`'s `GET /api/workflows`
    deep-equal lists the second Workflow; `test/usage-cost.test.ts`'s schema
    version pin moved 13 → 14. No other existing assertion changed or was
    weakened.

- **22:** Tree limits and the token budget. Choices the ticket left open, in
  rough order of how much they would matter to change:
  - **Unlimited is `null`, defaults come from the daemon, `0` is refused.**
    v1 wrote `0` for unlimited (its `--max-subagent-rejections` and
    `--max-plan-changes` defaults are `0`); here `null` is the unlimited marker
    both at launch (`limits: { maxDepth: null }`) and on `Session.limits`, an
    omitted field takes the default, and `0` is a `400 invalid_request` whose
    message says so ("0 is not a limit — use null for unlimited"). Bounds:
    `maxDepth` 1–32, `maxConcurrentActiveAgents` 1–1000, `maxTotalSpawned`
    1–100 000, `maxReviewRejections` 1–1000; `tokenBudget` 1–10¹² tokens. All of
    them are checked in `Factory.launch` **before** the bindings, the Sandbox
    source, the Sandbox directory or the Session row exist, so a refused launch
    leaves nothing behind (asserted in-process and over HTTP).
  - **The counting rules** (stated identically in `src/sessions/limits.ts`,
    api.md and workflows.md, and pinned by boundary tests):
    **depth** — the Session's own Workflow run is 0, `Subagent.depth` is
    parent + 1, a proposal from depth `d` names depth `d + 1` (so `maxDepth: 1`
    allows a child and refuses a grandchild; a child Workflow's own orchestrator
    continues the count). **Concurrent active Agents** — Agents of the Session
    with status `working` or `queued` across the whole tree, **excluding the
    proposing run's own Agents** (the orchestrator's turn ends with the control
    tool call, so it does not work while its Subagents do; without that
    exclusion a limit of 1 would forbid every proposal), **plus one per proposed
    Subagent** (a child Workflow run has one Agent acting at a time). **Total
    spawned** — every Subagent record the Session holds at every level
    (`running.subagents.length`) plus the proposal. **Review rejections** — per
    Workflow run, see below.
  - **Where the limits are enforced: at the proposal, in
    `validateSubagentProposal`.** The multi-task `validate` already looped over
    a batch's children, so it now passes `{ index, batchSize }` and the Factory
    checks the limits once per call, on the first child, with the whole batch
    counted. A refusal is therefore a `Correction:` tool result the orchestrator
    reads (naming the limit, the counts and what to do instead) and **nothing is
    created**. **Batches are all or nothing** — one call that crosses a limit is
    refused as a whole (a batch of 3 counts as 3), matching the rest of the
    proposal checks; the alternative (run the allowed subset, report the
    violators) would make the ids and the outcomes depend on which children
    happened to fit, and would let an orchestrator hammer a limit.
    **Second line:** `#runSubagents` refuses a Subagent that does not exist yet
    when the limits do not allow it (`400 limit_exceeded`, which fails that
    Session). That is for a Workflow that calls `host.runSubagent` without
    validating; the built-ins always validate, and a Subagent record that
    already exists (a replay) is resumed, never re-counted.
  - **What v1 did, quoted, and what was ported.** v1's flag is
    `--max-subagent-rejections N`, default `0` = unlimited
    (`v1/orchestrator/run.mjs`: "rejected delegations per goal before the
    session ends (main: goes to the human)"). Its engine (the `engine.mjs` of
    v1's broker folder, `reject_subagent`):

    ```js
    s.rejections[goalId] = (s.rejections[goalId] || 0) + 1;
    s.pending.delegation = null;
    const capped = cfg.maxSubagentRejections > 0 && s.rejections[goalId] >= cfg.maxSubagentRejections;
    if (!capped) { setState(s, "reject_subagent", "below rejection cap"); … return; }
    const reason = `the delegation of ${goalId} was rejected ${s.rejections[goalId]} times (--max-subagent-rejections)`;
    setState(s, "reject_subagent", "rejection cap reached");
    if (s.kind === "main") {
      s.humanRequest = { type: "abort", reason, report: "", notes: "" };
      fx.push({ type: "awaiting_human", request: s.humanRequest });
    } else {
      endSession(s, { reason, report: "", notes: "", verdict: "" }, ts);
    }
    ```

    and v1's `state-machine.mjs` routes `reject_subagent` at the
    cap to `AWAITING_HUMAN` for `main` and to `ABORTED` for an `orchestrator`.
    So: **the cap counts a rejection when the count reaches the limit** (with a
    limit of 2, the second rejection caps), the run does not loop again, the
    main session goes to the human and a Subagent's session ends with the reason.
    Ported as `Session.limits.maxReviewRejections` with v1's default (**null =
    unlimited**): the engine marks the reviewer's rejecting tools
    (`ControlToolSpec.reviewRejection`: `request_result_changes`,
    `request_plan_changes`, `request_task_changes`, `reject_amendment` — a
    skill-install rejection is not one), counts the accepted calls per Workflow
    run (v1 counted per goal, i.e. per delegation, which is a child run here),
    and at the cap — when `rejections >= limit`, the same boundary as v1 — the
    **Session's own run** is **blocked** for the Operator instead of looping
    again: `pauseReason: "review_limit"` (a new blocking reason), the derived
    needs-you inbox item `blocked:<sessionId>`, one `session_blocked`
    notification naming the count, the tool and the limit, and the next phase
    parks at the pause gate. The rejection that hit the cap still stands (the
    worker has the reviewer's required changes); resuming the Session lets the
    work go on, and the reviewer's next rejection blocks it again (the count is
    not reset — as in v1, where the count only ever grew). A **Subagent's run**
    fails at the cap: the run returns `failed` with `the reviewer called
    <tool> N time(s), reaching this Session's maxReviewRejections limit of L:
    the run stops asking the worker for changes`, the Subagent's record says
    `failed` with that error, and its parent orchestrator reads it in the
    outcome. v1 ended the child's session (`ABORTED`); a v2 Workflow cannot end
    in `aborted` itself (ticket 20's note), so `failed` is the equivalent.
    **Why blocking rather than failing the root run:** it is what v1 did (the
    human decides), and it is what the glossary's "needs you" machinery is for;
    failing would end a Session that the Operator might want to push through.
    **A replay does not re-block:** the engine recounts a run's rejections from
    the transcripts, and `RunScope.replayedHandoff` tells the Factory that the
    handoff came from the transcript rather than from a model request, so a
    Session the Operator resumed is not blocked again by a restart (tested).
  - **The Workflows' own 25-round guards are reconciled, not left beside it.**
    Each built-in Workflow's per-loop guard (`MAX_REVIEW_ROUNDS`,
    `MAX_PLAN_ROUNDS`, `MAX_TASK_ROUNDS`, `MAX_ORCHESTRATOR_ROUNDS`, all 25)
    now applies **only when the Session sets no `maxReviewRejections`**
    (`host.limits.maxReviewRejections === null`). Without that, a Session
    launched with `maxReviewRejections: 30` would still be failed at 25 by its
    Workflow; with it there is exactly one cap: the Operator's when there is
    one, the Workflow's per-loop sanity guard otherwise. Tested both ways (26
    rejections complete under a limit of 30; 26 rejections still throw under no
    limit).
  - **Token budget: `Session.usage.tokens.total`, `>=`, checked inside
    `Factory.recordUsage`.** The field is T13's `tokens.total`, which includes
    input, output and both cache categories — the same number the usage page and
    the Dashboard show, and the one an Operator can see; counting only input and
    output would surprise them. The comparison is `used >= budget` ("has come to
    its budget"), so a budget of exactly the tokens spent is exhausted. The check
    lives in `recordUsage`, after the row is written and only when the row is
    new: every Agent response goes through `#recordAssistantUsage` → `recordUsage`
    today, and a later compaction or other auxiliary call that passes a durable
    `requestKey` gets the check for free. A request is never cut mid-flight: its
    usage is recorded when its message is finalized, and the block is applied
    then (synchronously, before the transition that follows).
  - **The block: pause with `token_budget`, gate closed, one notification to
    the Session's recipients.** `setSessionPaused(id, true, "token_budget")`,
    `gate.pause()`, and a `session_blocked` notification **without**
    `ownerOnly` (so the Session's recipients get the mail, per T15's rule for a
    Session-level block) whose message names the numbers ("it has used 1200
    tokens, reaching its token budget of 1000") and whose email "Why it is
    blocked" section shows them (a new optional `detail` on the notification
    subject; the disk guard keeps showing its reason literal). The derived
    inbox lists `blocked:<sessionId>` and says "Raise its token budget to let it
    carry on, or abort it." (`blockedItemAdvice`, per reason).
    **Idempotent:** the check returns early when the Session is already paused
    on `token_budget`, and usage records are written one at a time, so two
    Agents finishing together produce one pause and one notification — the
    dedupe key carries the budget and the tokens used at the crossing
    (`session_blocked:<id>:token_budget:<budget>:<used>`), so a *later*
    crossing is a new notification (tested with two `recordUsage` calls in one
    tick and with a raised budget crossed again).
  - **Raising the budget clears the block and the Session carries on**
    (`PUT /api/sessions/{id}/budget`). `200` with the Session; `400
    invalid_request` for a bad value; `404`; `409 invalid_state` for a terminal
    or archived Session. Allowed while running, paused and blocked. When a
    `token_budget` block no longer holds (unlimited, or above the used total)
    the pause and the gate are cleared and the run continues — the Operator does
    not have to click Resume (the recommended "clears the blocking condition,
    then the Operator resumes" would have left a paused-but-unblocked Session
    whose gate is still shut, and `resume()` returns early when `paused` is
    false, so it could never have reopened: the two-step flow does not work with
    this pause model). Lowering the budget below what has been used, or setting
    one that the usage has already reached, blocks the Session at once.
    The reverse guard: **`resume()` refuses a `token_budget` block** (`409
    invalid_state`, pointing at the budget endpoint) — resuming without raising
    would make one more request past the budget; the block is cleared by the
    budget, not by a resume. The Operator's own pause is untouched by any of
    this.
  - **A Session that completes with its budget spent still completes.** The
    budget block is applied on the usage record; if the very next thing the
    engine does is finish (an `awaiting_final_approval` or a completed
    Session), the terminal status clears the pause and the Session is
    `completed`, with the `session_blocked` notification of the crossing on
    record. Note also that the derived inbox lists the **approval** item, not
    the blocked item, while a Session is `awaiting_final_approval`. Both are
    documented rather than special-cased; the e2e's block happens while the
    Session is working.
  - **Schema version 17** and the two new columns (`sessions.limits` JSON,
    `sessions.token_budget` INTEGER). An older row's `limits` reads back as the
    defaults, so a pre-ticket-22 Session is limited at 6/16/unlimited/unlimited
    from the moment it is recovered. `test/usage-cost.test.ts`'s version pin
    moved 16 → 17.
  - **The launch form's advanced options** are a collapsed `<details>` at the
    end of the form: four number fields (placeholders 6, 16, unlimited,
    unlimited), an "unlimited" checkbox each (which disables its number field
    and sends `null`), and the token budget (placeholder "no budget"). A number
    that is not a positive whole number is refused in the page before anything
    is sent. The existing launch fields and their test ids are unchanged.
  - **A race fixed in the new Dashboard code:** the raise-budget control
    applied the `PUT` response with `setSession`, and when the resumed run's
    `session` events arrived before that response was handled, the older body
    overwrote the newer state — the page sat at "reviewer reviewing" while the
    Session was `awaiting_final_approval`. `SessionView` now counts the `session`
    events it has applied and ignores a response that was asked for before an
    event arrived. (`SessionControls`' pause/resume path returns the state it
    just set and is not affected; worth copying the guard for any new "apply the
    response" control on a live page.)
  - **What changed in existing tests:** `test/events-hub.test.ts` `sessionOf`
    gained `limits` and `tokenBudget`; the fake `WorkflowHost`s of
    `test/multi-task.test.ts`, `test/planned-one-shot.test.ts`,
    `test/workflow-engine.test.ts` and `test/parallel-subagents.test.ts` gained
    `limits`, and their engine hosts `subagentId` and `reviewRejectionLimit`;
    `test/usage-cost.test.ts`'s schema version pin moved 16 → 17. No existing
    assertion changed or was weakened.
  - **Not done here (listed under "Deliberately not here yet" in api.md):** CLI
    flags for the limits and the budget; a Factory-wide token budget; the limits
    in a Tombstone; the limits editable after launch.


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

> **Superseded by 06 where it mentions a read-only Sandbox:** since 06 the
> reviewer gets a fresh Review view whose writes are discarded (plus persistent
> `/notes`), not a read-only mount, and the Sandbox is a layered store that
> completes on one flattened Layer. See the 06 notes and
> `docs/v2/sandbox-store.md`.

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
tool), the reviewer's Sandbox view (read-only in 03; since 06 a discarded Review view) plus its writable `/scratch`,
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

### 05 acceptance demo

The ticket's acceptance criteria are covered by `npm test`:

- `test/provider-limits.test.ts` (real daemon, real rootless Podman, the faux
  Provider only, limits set through `PUT /api/providers/faux/limits`):
  concurrency 1 with two Sessions → at most one request in flight (read off
  the start/end spans of `PAT_A_MAT_FAUX_TRACE`) and the other Agent reports
  `queued`, both completing; a per-model override beats the Provider's cap
  (2 → overlap 2, then `perModel.m1.concurrency: 1` → overlap 1); a request
  budget of 2 per 900 ms delays the third request until the window rolls over;
  three faux 429s back off with a growing delay (300 → 600 → 1200 ms) and then
  succeed with a single assistant turn in the transcript; a usage-limit error
  backs off and succeeds; v1's outage policy waits out two 503s and gives up
  when the budget is spent; pausing a queued Session frees its slot for the
  other Session and makes no request until resumed; a slot is released after a
  success, after a failed request and after an abort (a later Session still
  gets it); aborting while queued or during a 30 s backoff returns at once and
  the daemon stops on SIGTERM in milliseconds.
- `test/providers-api.test.ts`: the built-in faux Provider and pi-ai's catalog;
  a catalog Provider added with a sentinel key (secrets file mode `0600`, the
  key in no response of create/get/list/patch/limits/key and in no Session file
  or log line, before and after a key rotation), removal and deletion of the
  key; a custom endpoint with typed model ids (no request made); discovery
  against a loopback stub (asked once, with the key; re-discovery refreshes and
  keeps; a failure is `400 discovery_failed` and stores nothing); model
  metadata pinned, persisted across a restart, cleared back to the discovered
  value; Provider limits round-trip and refuse bad values; a launch refused
  with `provider_not_configured` / `unsupported_model` for an unknown Provider,
  a keyless Provider and an unknown model; the REST errors (400/404/405/409).
- `test/provider-limits-logic.test.ts` pins the pure parts down with
  millisecond timings: the v1 backoff schedule, classification, retry counts,
  adaptive level, semaphore FIFO and abort, the budget window, per-model
  overrides, a paused request holding no slot and an aborted wait never
  acquiring one.
- `test/secrets-file.test.ts`: mode `0600`, atomic write, names and values,
  the ticket-09 name space, and the masking rule.
- `test/dashboard-providers.test.ts` (Chromium): add a catalog Provider with a
  key on the Providers page, see only the mask afterwards, set limits, pin a
  model's context window, rotate the key, find the Provider and its models in
  the launch form, delete the Provider; and a Session page showing an Agent as
  `queued` while the concurrency cap holds its request back.

By hand: `PAT_A_MAT_HOME=<tmp> node bin/pat-a-mat.ts serve --port 8791`, then
`POST /api/providers '{"kind":"catalog","id":"anthropic","apiKey":"sk-…"}'`
→ `hasKey: true, keyMask: "••••…"`, `ls -l <tmp>/secrets.json` → `-rw-------`,
`GET /api/providers/catalog`, `PUT /api/providers/anthropic/limits
'{"concurrency":2}'`, and `#/providers` in the Dashboard.

### 06 acceptance demo

Measured on this host with `npm test` (node --test, concurrency 2, real
rootless Podman, the faux Provider only):

```
ℹ tests 137
ℹ pass 137
ℹ fail 0

real  0m43.9s   (incl. vite build; the next full run 43.3 s; one run under
                 load was 48.6 s)
```

(`cd v1 && npm test`: 229 pass. After the runs: `podman ps -a` and
`podman images` empty, no `fuse-overlayfs` process or mount, no
`/tmp/pat-a-mat-*` directory left.)

The seam-2 suite (`test/sandbox-store.test.ts`, 19 tests, ~5 s) covers every
acceptance point; the numbers it asserts:

- **Usage / no full copy:** a 200,006-byte Sandbox plus one 32-byte delta
  Checkpoint: the Checkpoint is 32 bytes, total usage `200,006 → 200,038`
  (+32 exactly), and the Checkpoint is more than 1000× smaller than the
  Sandbox. An Overlay's `overlayBytes` is exactly what was written into it.
  Flattening 150,024 bytes across 3 replaced Layers yields 50,014 bytes in one
  flattened Layer (the replaced Layers are dropped).
- **Overlay isolation:** two Overlays written through two real Containers:
  each sees its own files and the base Layer, never the other's; a fresh
  Container re-attached to the same Overlay after removal still sees its work
  and still not the other's.
- **Checkpoint immutability:** manifest hash recomputed by `verifyLayer` is
  unchanged after further Overlay writes, after a Review view writes/deletes
  files, and after Integration; later Overlay writes never land in the
  Checkpoint Layer; the second Checkpoint holds only what changed after the
  first; the same `key` returns the same Checkpoint.
- **Review view / Notes:** writes are visible in the round's view, gone after
  `discardView`, a fresh view over the same Checkpoint sees none of them;
  Notes persist into the next round, are not in any Layer or the worker's view,
  a worker Container has no `/notes` mount and the worker's tools refuse
  `/notes/...`; `deleteNotes` removes the directory (`usage().notesBytes` drops
  to 0).
- **Integration:** disjoint Checkpoints apply (appended as top Layers);
  an overlapping Checkpoint is a Conflict naming `["shared.txt"]` and applies
  nothing; Conflicts cover deletion vs modification, deleted directory vs file
  under it (`["dir","dir/new.txt"]`), opaque directory vs child
  (`["op","op/y.txt"]`), file→directory type change, and `exclude` keeps paths
  out of Conflict detection.
- **Formats:** Checkpoint Layer has a char 0/0 whiteout node for the deleted
  file, `user.overlay.opaque=y` (and no `user.fuseoverlayfs.opaque`) on the
  opaque directory, no `.wh..wh..opq`/`.wh..opq` names, no added-then-deleted
  file, and no base files. Without an xattr helper, new directories still
  freeze and an opaque override throws `xattr_unavailable`.
- **Flatten:** one `flattened` Layer; combined content identical; no device
  node, `.wh..` name or overlay xattr anywhere in its tree; a fresh Overlay
  sees the same content; flatten refuses while an Overlay or Review view is
  open (`views_mounted`).
- **Export:** two exports of the same stack have the same SHA-256; the tar
  names exclude a deleted file, include directories, a symlink and a long-name
  PAX entry; adding a file changes the hash.
- **Git hazards:** two repos: repo A reports ` M README.md`, the local-only
  branch, its one unpushed commit and one stash; repo B (no remote) reports an
  untracked file, its commit and `main` as local-only; scanning changes
  nothing in the Sandbox.
- **Archive:** removes `layers/`, `overlays/`, `views/`, `notes/` and reports
  the Layers removed and bytes freed; keeps `store.json` with the record and
  leaves a transcript beside the store untouched; idempotent.
- **Crash with mounts** (`test/recovery.test.ts`): SIGKILL the daemon while
  the worker Overlay view and a Review view are mounted (`mount` shows the
  Overlay view); restart on the same data dir unmounts the orphan and removes
  the old Review view's directory before listening, resumes from the worker's
  Checkpoint (its 32-byte delta still there), reports the reviewer's in-flight
  bash as interrupted, completes, integrates and flattens; final `mount` shows
  nothing under the data dir, no FUSE mount remains, the flattened Layer holds
  the worker's file, not the reviewer's discarded write, and the Notes are gone.

### 07 acceptance demo

Measured on this host with `npm test` (node --test, concurrency 2, real
rootless Podman, the faux Provider only, local git repositories and `file://`
URLs — no network, no GitHub):

```
ℹ tests 153
ℹ pass 153
ℹ fail 0

real  0m53.8s, 1m2.8s, 1m29.7s   (full runs incl. the vite build; the host
                 was shared with other work, load average 6 → 24. A fresh
                 `git clone` + `npm ci` + `npm test` at load 24 took 3m9s,
                 most of it the first Environment image pull and build.)
```

(`cd v1 && npm test`: 229 pass. After every run: `podman ps -a` and
`podman images` empty, no `fuse-overlayfs` process or mount, no
`/tmp/pat-a-mat-*` directory left.)

The acceptance criteria and where they are proven:

- **Tests for each source** — `test/sandbox-sources.test.ts` (store level, 11
  tests, ~0.5 s):
  - `empty` → one empty base Layer;
  - `clone` → a local repository (default branch) and `feature` via a
    `file://` URL: `README.md`, `feature.txt`, the exec bit of `bin/tool.sh`,
    `.git/HEAD` present, `git branch --show-current` = `feature`, `git status`
    clean, the cloned repo's `post-checkout` hook did **not** run, and the
    clone shares **no inode** with the source repository (`--no-local`); bad
    URL, missing repo, unknown branch, `--upload-pack=…`, `a..b`, an empty URL
    and an `ext::sh -c …` remote helper are all `invalid_source` and leave
    nothing on disk (and the helper never ran);
  - `host-path` → inside an Import root: content, nested directories, exec bit
    and mode `0600` preserved, inside symlinks copied as symlinks, the copy is
    independent of the host directory, a symlinked root accepted by its
    configured spelling;
  - `archive` → a tar written by `writeTarFile` (nested dirs, exec bit, symlink,
    long PAX name, empty dir) and the same tar gzipped extract to a Layer whose
    manifest equals the source tree's; real GNU `tar` archives (plain, `-z`,
    `--format=posix`) too; `./`-prefixed names and an in-archive hard link kept
    as a hard link;
  - **path rejection** (each asserted to leave no store behind): outside every
    root, a parent directory of the roots, no roots configured at all, a
    sibling whose name starts with the root's name (`/roots/a` vs `/roots/ab`),
    `..` in the requested path (`/roots/a/../outside`, `/roots/a/../a`,
    `/roots/a/../../outside/out.txt`), a symlink in the requested path that
    resolves outside (`escape`, `escape/sub`), a symlink inside the copied tree
    that points outside (absolute and relative), a relative path, a missing
    path, a file, an empty path; a fifo in the tree is `unsupported_entry`;
  - **unsafe archive entries** (each `invalid_source`/`unsupported_entry` and
    nothing on disk): absolute path, `..` (leading, middle, `a/../b.txt`),
    escaping symlink (relative, absolute, `../../../…`, gzip), escaping hard
    link (relative, absolute, to a missing file), writing through a symlink,
    char device, fifo, contiguous entry, `.wh.` and `.wh..wh..opq` names,
    duplicate file entry, file-vs-directory collision, corrupt checksum,
    truncated, not-a-tar, missing file, a directory, an empty name;
  - **caps**: 20 001 entries → `archive_too_large`; one entry declaring
    256 MiB + 1 → `archive_too_large`; a sparse 32 MiB + 1 archive file →
    `archive_too_large`; a gzip bomb (17 MiB of zeros in < 64 KiB) →
    `archive_too_large` (decompression cap, limit overridden in the test).
- **Import roots as settings, end to end** — `test/sandbox-sources-api.test.ts`:
  `GET /api/settings` starts `{ "importRoots": [] }`; a host-path launch is
  `400 import_root_denied` before any root is configured; `PUT` refuses a
  relative root, a missing root, a file, a duplicate and an empty root with
  `400 invalid_import_root` and stores nothing; after a valid `PUT` (the stored
  value is the resolved real path) the same launch succeeds **without a daemon
  restart**; the imported `seed.txt` is in Layer `L0001` and the worker read it
  inside its Container (the transcript holds `hello from the host`); the
  Session completes. Outside paths (`outside`, `../outside`, the escaping
  symlink, a sibling) are `400 import_root_denied` with no Session created.
- **Clone through the API**: `{ kind: "clone", url, branch: "feature" }` → the
  Sandbox holds `.git` on branch `feature`, clean, and the Session completes;
  a bad branch or a missing repo is `400 invalid_source` with no Session
  behind.
- **Upload + archive source**: `POST /api/uploads?name=content.tar` returns
  `{ id: upl_…, name, bytes, sha256 }`; an empty upload is `400
  invalid_request`; `GET` is `405`; a missing upload id is `400 invalid_source`
  on the launch; a corrupt upload is `400 invalid_source` and the upload is
  kept for a retry; a 32 MiB + 1 upload is `413 payload_too_large` and stores
  nothing. A successful launch consumes the upload (`uploads/<id>.tar` and
  `.json` gone).
- **Export round trip** (`test/sandbox-sources-api.test.ts`): Session A starts
  from an uploaded archive (nested dirs, exec bit, symlink, binary blob, long
  name, mode 0600, empty dir), the worker adds `out/result.txt`, the reviewer
  accepts, the Session completes. `GET /api/sessions/A/export` → `200`,
  `Content-Type: application/x-tar`, `Content-Disposition: attachment;
  filename="pat-a-mat-<A>.tar"`, `Cache-Control: no-store`, `Content-Length`,
  `X-Export-Sha256` = SHA-256 of the body; a second download has the **same**
  bytes; `HEAD` gives the same headers. Extracting the download yields a
  manifest **identical** to A's flattened Layer tree (paths, kinds, modes,
  content hashes, symlink targets); the exec bit, mode `0600` and the
  `../notes.txt` symlink target all round-trip. The export holds no
  `store.json`, `transcript.jsonl`, `secrets.json`, `notes/` or `exports/`,
  and does not contain the prompt canary — while A's worker transcript does.
  Uploading the download and launching Session B with it gives a base Layer
  whose manifest is identical to A's flattened tree. `404 not_found` for an
  unknown Session; after `archive()` of A's store, `409 invalid_state`.
- **Prompt file and the four sources in a browser** —
  `test/dashboard-sources.test.ts` (Playwright): the launch form's
  `launch-source` select offers exactly `empty`, `clone`, `host-path`,
  `archive`, each with its own fields (`launch-clone-url`,
  `launch-clone-branch`, `launch-archive`, `launch-host-path`); the Settings
  page saves an Import root (`settings-saved`, "1 Import root configured"),
  refuses a missing one (`settings-error`, "does not exist"); picking
  `task.md` in `launch-prompt-file` fills the prompt textarea with the file's
  text (`launch-prompt-file-name` shows the file); launching with the host path
  and the prompt from the file reaches a transcript whose task message is the
  file's text and whose worker read `seed.txt` from the imported host path;
  Final approval completes the Session and `export-session` downloads
  `pat-a-mat-<id>.tar` whose content is the Session's flattened Sandbox.
- **Existing behaviour kept:** all 137 tests of tickets 01–06 pass unmodified
  except one assertion in `test/sandbox-store.test.ts` that asserted the
  clone/host-path/archive sources were unimplemented (`unsupported_source`);
  it now asserts each of those sources is refused for the documented reason
  and still leaves no store behind. `test/dashboard-session.test.ts` (prompt +
  model only) passes untouched.

### 08 acceptance demo

Measured on this host with `npm test` (node --test, concurrency 2, real
rootless Podman, the faux Provider only, no network during a test — the nested
base image and the inner `hello-world` image are prepared by the run's global
setup):

```
ℹ tests 166
ℹ pass 166
ℹ fail 0

real  1m58.5s   (one full run incl. the vite build, the default Environment
                 image and the nested-Podman base image the global setup
                 builds, and the global teardown that removes them)
```

(`cd v1 && npm test`: 229 pass. After a run: `podman ps -a` and `podman images`
empty, no `fuse-overlayfs` process or mount, no `/tmp/pat-a-mat-*` directory
left.)

The acceptance criteria and where they are proven:

- **End-to-end: create an Environment from a minimal Dockerfile, build it, run
  a Session in it, and the agent-facing description appears in the system
  prompt** — `test/environments-session.test.ts`: `POST /api/environments`
  (`FROM debian:stable-slim` + one `RUN`), `POST …/build` streams
  `[pat-a-mat] building …`, `Successfully tagged …`, `[pat-a-mat] built …` and
  the record ends `built: true` with `image = localhost/pat-a-mat/env:<hash12>`;
  `POST /api/sessions` with `environment: "mini"` returns a Session whose
  `environment` and `image` say so; the run completes; **entry 1 of both
  Agents' transcripts** (`source: system-prompt`) contains the Environment's
  description verbatim, a `## Environment` section and the Cache path list.
  The same Session's tools ran inside that image (`bash`, `grep`,
  `write_file`), and the Sandbox holds what the worker wrote.
- **Writes to a Cache path do not appear in the Sandbox or its Checkpoints** —
  `test/environments-cache.test.ts`:
  - seam 2, the cache overlays: the Session's shared cache is the Overlay's
    **lower** layer (a file put there is visible to an Agent), an Agent's write
    lands in its own `upper` and in the shared cache nothing, a second Agent
    sees the shared file and none of the first Agent's writes, and discarding an
    Agent unmounts its views and removes its directories while the shared cache
    stays;
  - seam 2, the store: with `derivedPaths`, a Cache path's mount point and a
    nested Cache path are **not** in `checkpoint().changes`, not in the
    Checkpoint's tree, not in `flatten()`'s Layer and not in the export's tar
    entries — while a real file next to a Cache path (`.cargo/config.toml`) and
    the directory that holds it are;
  - seam 1, a live Session: the worker writes into `/sandbox/target` and
    `/sandbox/.cargo/registry`, sees both on a **later** call and again after
    the reviewer asked for changes (its Overlay was reset over its Checkpoint
    and its Container restarted, and its cache is still its own), the reviewer's
    `ls` of both is `[] []` in **both** rounds, every Layer's `changes` in
    `store.json` is free of
    `target`/`.cargo`, the flattened Sandbox holds only the worker's real file,
    the export tar holds no Cache path, and `sessions/<id>/caches` is gone after
    the Session completes;
  - seam 1, abort and crash: an aborted Session leaves no `caches` directory
    and no cache mount; a SIGKILL with a cache view mounted leaves the mount up,
    and the restart unmounts it, kills its `fuse-overlayfs`, removes the
    Agent's upper/work/view and the shared caches, and the Session completes.
- **Nested Podman works when enabled and is absent when disabled** —
  `test/nested-podman.test.ts`: in a Container of an Environment with the flag
  on, `podman load -i /opt/pat-a-mat/hello-world.tar && podman run --rm
  hello-world` prints "Hello from Docker!" (offline); `podman inspect` shows
  `HostConfig.Privileged` **false**, no `--privileged` in the create command,
  `CapAdd` exactly `CAP_SYS_ADMIN` + `CAP_NET_ADMIN`, `SecurityOpt`
  `unmask=all`, and `/dev/fuse` present inside the Container. With the flag off
  (the same image, in a Session): no extra capability or security option, no
  `/dev/fuse`, and `podman run` fails with an error instead of running. The
  Agent's system prompt says "Nested Podman: available" only when it is on.
- **Editing a Dockerfile changes the image tag, and an unchanged Dockerfile
  reuses the image** — `test/environments-api.test.ts`: the tag is
  `localhost/pat-a-mat/env:<sha256[0:12]>` of the Dockerfile text; a second
  build of the same Dockerfile answers one `[pat-a-mat] reused …` line, no
  `Successfully tagged`, the same `imageId` and an unchanged `builtAt`; `force:
  true` runs `podman build` again; editing the Dockerfile changes
  `dockerfileHash` and `built` becomes false, a launch is `400
  environment_not_built`, and the next build produces the new tag; a Dockerfile
  that fails (`RUN exit 7`) is recorded with `buildError`, its log and the last
  working image, and `built` stays false.
- **Harness helper (`rg`) read-only and used by the `grep` tool** —
  `test/environments-session.test.ts`: `rg --version` inside the Container
  prints `ripgrep 15.x`; writing to `/usr/local/lib/pat-a-mat/bin/…` fails with
  "Read-only file system"; `grep` for a word that is only in a **hidden** file
  answers `no matches` (ripgrep ran inside the Container and skipped it) while a
  normal match is found, and the daemon log says
  `grep: ripgrep is available in pat-a-mat-…`. With `PAT_A_MAT_HELPERS=none`
  the fallback runs: no `rg` in the Container, the walker finds the hidden
  file, and the log says ripgrep is not available.
- **Launch errors and the delete policy** — `test/environments-api.test.ts`
  (`400 unknown_environment`, `400 environment_not_built`, nothing created) and
  `test/environments-session.test.ts` (`409 invalid_state` while a Session is
  waiting for Final approval, `204` afterwards, the image still in
  `podman images`, the completed Session untouched).
- **Dashboard** — `test/dashboard-environments.test.ts` (Playwright): the
  launch form's `launch-environment` starts on `default`; the Environments page
  creates `browser` (id, name, Dockerfile, description, Cache paths), presses
  Build and the log streams into `environment-build-log` (`Successfully tagged`,
  then "Built from the current Dockerfile"); the description is edited and
  saved; the launch form offers the new Environment; a Session launched in it
  records `environment: "browser"` and its worker's system prompt carries the
  edited description; the Environment is deleted from the page once the Session
  is completed.
- **Existing behaviour kept:** all 153 tests of tickets 01–07 pass; the only
  adaptations were shapes that legitimately grew (`Session.environment`,
  `Session.image`, `SCHEMA_VERSION` 5) plus the `dashboard-providers` race fix
  noted above.

### 09 acceptance demo

Run by hand against a temporary data directory inside the sandbox (deleted
afterwards) with a faux script whose worker counts the characters of
`$OPENALEX_KEY`, prints it, writes it into `/sandbox/leak.txt` and reads it
back, and whose reviewer counts it again — real rootless Podman, faux Provider
only:

```
$ POST /api/secrets {"name":"OPENALEX_KEY","value":"sk-live-OPENALEX-0123456789"}
{"name":"OPENALEX_KEY","envVar":"OPENALEX_KEY","createdAt":"…","updatedAt":"…"}
$ POST /api/secrets again                     409 {"error":{"code":"already_exists",…}}
$ POST /api/secrets {"name":"SHORT","value":"ab"}
  {"error":{"code":"invalid_secret","message":"a Secret value must be at least 8 characters: …"}}
$ POST /api/secrets {"name":"PATH","value":"…"}
  {"error":{"code":"invalid_secret","message":"PATH is reserved: every Container and shell uses it for its own environment"}}
$ GET /api/secrets        both names, and no value anywhere in the body
$ POST /api/sessions {"secrets":["NOPE"], …}   400 {"error":{"code":"unknown_secret",…}}
$ POST /api/sessions {"secrets":["OPENALEX_KEY"], …}   201, "secrets": ["OPENALEX_KEY"]
$ GET /api/sessions/ses_…   {"status":"completed","secrets":["OPENALEX_KEY"],"error":null}

worker's tool results:
  '27\n'                                 echo -n $OPENALEX_KEY | wc -c  → the right length
  'v=[REDACTED:OPENALEX_KEY]\nrc=1\n'    echo "v=$OPENALEX_KEY"; printenv OTHER_KEY  → marker, and the ungranted one absent
  'wrote\n'
  '1\tkey=[REDACTED:OPENALEX_KEY]'       read_file of the file it just wrote
reviewer's tool results:
  '27\n'                                 grants are Session-wide, and redacted there too

$ grep -rl 'sk-live' <data dir>
  secrets.json                                                   (where the value belongs)
  sessions/ses_…/sandbox/layers/L0003/tree/leak.txt                (the file the Agent wrote it into: the Sandbox is its own)
$ grep -c 'sk-live' trace.jsonl → 0 ; grep -o 'REDACTED:OPENALEX_KEY' trace.jsonl | wc -l → 2
$ daemon log: "Secrets granted: OPENALEX_KEY" and no value; "secret OPENALEX_KEY: stored (27 characters)"
$ podman ps -a: empty after the Session completed
```

`npm test`: **180 tests, 180 pass**, 148–156 s at load ~3 and 319 s at load
~5 (`node --test`, concurrency 2, real rootless Podman, faux Provider only;
the run includes the ~18 s of `test/secrets-e2e.test.ts`; the wall clock was
2m31–2m38 at load ~3 including the vite build and the global setup's image
builds, 5m22 at load ~5). `cd v1 && npm test`:
229 pass. After the run `podman ps -a` and `podman images` were empty and no
`/tmp/pat-a-mat-*` directory was left.

What the new tests cover, against the acceptance criteria of `09-secrets.md`:

- **A granted Secret is usable and redacted everywhere else**
  (`test/secrets-e2e.test.ts`): `echo -n $OPENALEX_KEY | wc -c` gives the value's
  length (27) in the worker's Container and in the reviewer's;
  `["[REDACTED:OPENALEX_KEY]\nrc=1\n"]`; the marker appears in `bash`
  output, `read_file`, `list_dir` (a file named after the value), `grep` (a
  match that holds it), and in output longer than the truncation budget with the
  value placed exactly where `truncateMiddle` cuts (no value, no `sk-live`
  fragment). The transcript, the faux request trace, every API response (Session
  list, Session detail, Secrets list, Secrets entry, transcript page) and the
  daemon log hold no value and no fragment of it, and a sweep of the whole data
  directory finds it only in `secrets.json` and inside the Session's Sandbox
  (`leak.txt`, and `store.json`'s change list for the file *name*).
- **An ungranted Secret is absent from the exec environment**
  (`test/secrets-e2e.test.ts`, second and first tests): `printenv
  UNGRANTED_KEY` gives `rc=1`, `env | grep -c UNGRANTED_KEY` gives `0`, and the
  ungranted value appears in no response and no file; a launch naming a Secret
  that is not stored is `400 unknown_secret` and creates no Session and no
  Sandbox directory.
- **Secret values are never returned by the API** (`test/secrets-api.test.ts`):
  create, list, get, replace, delete, every error body and the Session bodies
  are scanned for the value; the secrets file is `0600` holding
  `secret/OPENALEX_KEY`; SQLite (with its WAL) holds the granted **name** and no
  value; the value fields of the Dashboard are write-only and cleared on save,
  and the page content never holds a value (`test/dashboard-secrets.test.ts`).
- **Never in the Container** (`test/secrets-e2e.test.ts`): while the worker's
  Container runs, `podman inspect` (the whole JSON), `Config.Env`, `ExecIDs`
  (empty) and `/proc/1/environ` hold no Secret value and no grant; host
  sentinels are absent from the exec env, the inspect output and
  `/proc/1/environ`; a later exec in the same Container gets nothing once the
  Secret is deleted.
- **Recovery** (`test/secrets-e2e.test.ts`): SIGKILL mid-Session, restart on
  the same data directory — the resumed worker's exec still has the grant
  (it counts 27 characters again) and the transcript, trace and log hold no
  value.
- **Dashboard** (`test/dashboard-secrets.test.ts`, Playwright): the Secrets
  page stores, replaces and deletes a Secret; the launch form shows
  `launch-secrets-warning` and one checkbox per Secret whenever a Secret can be
  granted (and `launch-secrets-empty` with no warning when none can); a Session
  launched with the grant lists it on its page; the page content never holds a
  value.
- **The 166 tests of tickets 01–08 pass**, and `cd v1 && npm test` is still
  229. One existing file changed: `test/provider-limits.test.ts`'s fixed
  slow-turn windows (see the notes above) — no assertion was touched.

- **09:** Named Secrets, their grants, per-exec injection and redaction.
  Decisions worth a human look:
  - **No new ADR.** ADR-0001 (secrets never leave the host) and the SPEC's
    "secrets enter a container only as per-exec environment variables for
    sessions that were granted them" are implemented as written; the
    mechanism, the marker and the name rules are recorded in `api.md` →
    "Secrets (ticket 09)". Nothing architectural changed.
  - **The Secret's name is the environment variable** (`OPENALEX_KEY`), with no
    second mapping to maintain. Reserved: the Factory's own (`CONTAINER_ENV`,
    the shell's, Podman's `container`), **Podman's client variables**
    (`CONTAINER_HOST`, `CONTAINERS_CONF`, `REGISTRY_AUTH_FILE`, … — the value is
    handed over through the `podman` child's environment, so a Secret named like
    one of those would be read by Podman itself) and anything under
    `PAT_A_MAT_`. This is what ticket 15 (`SMTP_PASSWORD`) and ticket 30
    (`GITHUB_TOKEN`) need.
  - **A value must be 8–8192 characters, no control characters.** The shortest
    value that can be stored is 8 characters, so "a one-character Secret that
    redacts every occurrence of that character" cannot be created: it is a
    `400 invalid_secret` that says why. The matcher is the **literal value**,
    case-sensitive; longer values first; two Secrets with one value name the
    first by name. `test/secrets-redact.test.ts` and the API test pin all of
    this, including the short-value refusal.
  - **The marker is `[REDACTED:<NAME>]`.** It names the Secret (useful to the
    Agent and the Operator) and holds no part of the value, nor anything
    derived from it.
  - **How the value reaches the exec (and the `ps` trade-off):** `podman exec
    --env NAME` **without** `=VALUE` — Podman copies the value from its own
    client process's environment, which the daemon sets for that one exec.
    Chosen over `--env NAME=VALUE` (value in the host argv: visible in `ps`
    and `/proc/<pid>/cmdline` to every user) and over an `--env-file` (a
    value-bearing file on disk to clean up, and a leftover on a crash). The
    value is then in `/proc/<pid>/environ` of the short-lived `podman` child —
    readable **only by its owner** (the Operator who already owns
    `secrets.json`), and gone when the exec ends. Measured on this host
    (Podman 4.9.3): `podman inspect` (`Config.Env`, `ExecIDs`), `/proc/1/environ`
    and a later exec carry nothing, and values with spaces, quotes, `$` and `=`
    arrive byte-for-byte. `test/secrets-e2e.test.ts` asserts it.
  - **Which tools get the env:** every generic tool's exec (see notes). The
    Factory wraps the Container instead of teaching every tool about Secrets;
    `ContainerSpec` stays secret-free.
  - **Deletion while granted:** allowed at any time. The grant is a name on the
    Session and stays; from the next exec on there is no variable for it, and
    no marker either (nothing left to redact). A Session's `secrets` field, its
    transcript and its log therefore keep saying which Secret it *was* granted.
  - **Redaction across cuts:** redact first, cut after. `bash`'s output is
    redacted before `truncateMiddle`, `read_file`'s text before
    `formatLineRange`, a `grep` match before `clip`, and output the runtime
    capped by bytes gets its last `maxLength - 1` characters dropped (a byte
    cap can split a value, and half a value is no longer a literal match).
    Tested with a value placed exactly where `truncateMiddle` cuts (a 41 kB
    output), with several occurrences on several lines, and by unit tests for
    `Redactor.capped`.
  - **Transcript redaction is the backstop:** `TranscriptWriter` applies the
    redactor to every message it writes, so the stored transcript cannot hold a
    granted value even if a tool forgot something (and an Operator-pasted value
    is stored redacted too — it still reaches the model as prompt text).
  - **The grants are not mentioned in the system prompt.** Ticket 09 does not
    ask for it and adding text to every Session's system prompt would churn the
    transcripts of every existing test. The Operator names the variable in the
    prompt, and an Agent can see it with `env` (as `NAME=[REDACTED:NAME]`). If
    the human wants the Agents told automatically, that is a small change to
    `src/sessions/environment-prompt.ts`.
  - **No masked value in the API.** Unlike a Provider key (which reports
    `keyMask`), a Secret reports nothing derived from its value; the Dashboard
    shows the name, the environment variable and two timestamps.
  - **`SCHEMA_VERSION` is 6** (`sessions.secrets`, `secret_meta`). The secrets
    file format is unchanged (`version: 1`, `secret/<NAME>` keys next to
    `provider/<id>`).
  - **Residual channels, on purpose:** a value written into a file in the
    Sandbox stays there (and in the Sandbox's export and `store.json`'s change
    list if the *file name* holds it); a value the Agent transforms is not
    matched; a value pasted into the prompt reaches the model. The sweep test
    (whole data directory, minus `secrets.json` and the Session's Sandbox) finds
    the value nowhere else — not in transcripts, not in SQLite (WAL included),
    not in the trace, not in the log.

- **10:** Skill library, per-Session `/skills`, and `propose_skill_install`.
  Decisions worth a human look:
  - **Library layout.** `<data dir>/skills/<name>/` holds one copy per
    installed skill; SQLite (`skills` table, `SCHEMA_VERSION` **7**) holds
    the metadata. A skill's name is its frontmatter `name`, so the folder an
    operator adds does not dictate the library name. `sessions.skills` is a
    JSON array of `{name, contentHash}`.
  - **Pins are a flag.** `pinned` is `true`/`false`; installing a name that
    already exists replaces it unless it is pinned, and a pinned skill is
    `409 skill_pinned` unless the request carries `repin: true`. A repin
    keeps the pin unless `pin: false`. `version` is the resolved version
    string: the `commit` from the skills CLI's `skills-lock.json` for a
    skills.sh install (falling back to its reported `hash`, then the content
    hash), and the content hash for a local folder; `contentHash` is always
    the SHA-256 of the library copy.
  - **Local folders are Operator-trusted paths, content is not.** Any host
    folder the authenticated Operator names is read (the ticket asks for a
    "local skill folder", not an Import root), but its contents are validated:
    only regular files and directories are copied, **any** symbolic link is
    refused (not only escaping ones — smallest safe policy), special files
    are refused, entry names are checked and resolved paths must stay inside
    the folder, and `SKILL_LIMITS` cap the folder (500 files, 200 dirs, 8 MiB
    per file, 16 MiB total, 16 deep, `SKILL.md` ≤ 256 KiB). `SKILL.md`
    frontmatter is parsed by a small YAML-lite parser (simple `key: value`,
    quotes, `|`/`>` scalars, CRLF; nested blocks ignored); `name` and
    `description` (≤ 1024 chars, folded to one line) are required. Copies are
    staged and validated in `<home>/skills/.tmp-*` before a rename into place,
    so a refusal leaves nothing behind.
  - **skills.sh invocation.** The Factory runs the `skills` CLI on the host
    (never in a Container): `skills add <ref> [--skill <selector>] -y --copy
    --agent claude-code --json --no-telemetry`, via `spawn` with an argv
    array (no shell), in a throw-away working directory under
    `<data dir>/tmp`, with an allow-listed child environment (PATH, HOME,
    TMPDIR, locale, XDG dirs, `npm_config_cache`, proxy/TLS vars, NO_COLOR,
    CI — never the daemon's env), 120 s timeout, 256 KiB output cap. The
    binary is `PAT_A_MAT_SKILLS_CLI` if set, else `skills` on PATH, else `npx
    -y skills@1.11.0`. The JSON stdout must report exactly one installed
    skill whose folder is inside the working directory; the result is then
    validated like a local folder. Any CLI failure/timeout/unusable output is
    `502 skill_install_failed` with the output; no CLI is `503
    skills_cli_unavailable`. The `--agent claude-code --copy` choice gives a
    filesystem location (`<workdir>/.claude/skills/<name>`) we control and a
    `skills-lock.json` with the upstream commit as a real resolved version.
    Exercised once for real (see Notes for later tickets); tests use a fake
    `skills` binary on a temporary PATH and never touch the network.
  - **Per-Session view, not FUSE.** A Session's skills are plain copies in
    `<data dir>/sessions/<id>/skills`, bind-mounted **read-only** at `/skills`
    in every Agent's Container (a new `ContainerSpec.skills` / `ContainerView.
    skills`, `SKILLS_MOUNT`). Plain bind mount because host changes are then
    visible in a running Container: a runtime-approved skill is copied into
    that directory and becomes readable without a restart. The view is
    removed when the Session ends (completed/failed/aborted), when an abort
    has no live run, when a resume fails, and by a startup sweep for every
    Session not being resumed; a graceful Factory shutdown keeps it for the
    resumed Session.
  - **Confinement.** `/skills` joins `resolveAgentPath`'s roots when
    `ContainerView.skills` is set (read tools, `grep`, `bash` reach it).
    `write_file`/`edit_file` refuse a `/skills` path with a clear error, and a
    `bash` write fails on the read-only mount. The `AgentPath` shape was not
    changed (no new field), so existing path tests were untouched.
  - **System prompt listing format.** `systemPromptFor(rolePrompt, environment,
    skills)` adds a `## Skills` section only when the Session has skills: a
    lead line, then one line per skill `- <name>: <description> —
    /skills/<name>/SKILL.md`. The description is read from the Session's copy
    of `SKILL.md` (the library record is only a fallback). Kept as reusable
    `SkillListing`/`skillsSection` for ticket 18's agent definitions.
  - **`propose_skill_install` shape and the runtime path.** Arguments
    `{ name: SkillName, reason, from? }`, `from` an optional skills.sh source
    (`owner/repo`, `owner/repo@skill` or a URL) for a skill not in the
    library. The Worker calls it in `worker_working` (its legal tools are now
    `submit_result` and `propose_skill_install`); it ends the turn and the
    Session becomes `reviewer_skill_review` with the reviewer's legal tools
    `approve_skill_install {note?}` / `reject_skill_install {reason}`. The
    reviewer's message carries the proposal and what the Factory knows (in the
    library: description/source/version/pinned; already in the Session). The
    Workflow refuses an unusable proposal (bad name, blank reason, already in
    the Session, neither in the library nor given `from`) with a `Correction:`
    tool result via the new `validateTool` hook; a malformed name is refused
    earlier by the tool parameter schema. On approval the skill is resolved
    (library copy, or installed from `from` via the CLI), copied into the
    Session's view, added to `Session.skills`, and the worker's **next turn**
    opens with a Factory message naming the skill, its description and
    `/skills/<name>/SKILL.md` (purpose `skill-approved`); the system prompt
    stays as it was recorded at launch. On rejection nothing is installed and
    the worker's next turn opens with the reason (purpose `skill-rejected`).
    An approved install that fails (no library entry and no source, CLI
    failure, a differently named skill) tells the worker that instead and
    carries on.
  - **Choice: the reviewer decides from the proposal message, in a
    `reviewer_skill_review` state, not by reusing `reviewer_reviewing`.** A
    distinct status keeps the state machine's legal sets unambiguous and is
    visible in the Dashboard. The reviewer gets a throw-away Overlay
    (`skillreview`) at `/sandbox` for that phase so a tool call cannot fail
    before any Checkpoint exists; it is discarded with the Container when the
    phase ends (a crash there is cleaned up by the next replay or the
    orphan sweep).
  - **Recovery** replays the worker's phases, the skill-review phases and the
    reviewer's phases from the transcripts with three counters, re-runs the
    install idempotently, and does not re-send a Factory message the
    transcript already holds. A crash after an approval keeps the Session's
    view (the per-Session directory is kept for resumed Sessions) and the
    recorded `Session.skills`; the startup sweep removes only views of
    Sessions that are not resumed.
  - **`skills` is per Session, not per Slot** — the spec says "for each
    session or each slot"; per-Slot skills are left to agent definitions
    (ticket 18) and are noted as deliberately not here yet.


### 11 acceptance demo and measured thresholds

Run by `npm test` (and by hand against the sandbox). Everything below was
observed on this host (`Pop!_OS 24.04`, Node 26.15.1, Playwright 1.66.1 with
Chromium **161.0.8219.4**, rootless Podman 4.9.3, faux Provider only):

```
$ node --test --test-global-setup=test/global-setup.ts test/transcript-paging.test.ts
  6 tests pass (cursor paging stable under appends, `before` paging, 500-entry
  cap, index under truncation/torn/rewrite/replacement, index-only pages: a
  page scans 0 bytes and an append scans only the appended bytes,
  API: seeded 1200-entry transcript, huge limit returns 500 entries,
  `after=0&limit=100000` -> 500, Session detail has no transcript content)

$ node --test --test-global-setup=test/global-setup.ts test/events-websocket.test.ts
  3 tests pass (plain GET 401/426; query token ignored; wrong token -> 4401;
  silent socket -> 4401 after 5 s; two Sessions A/B: a client subscribed to
  A/worker got A's transcript.entry + transcript.delta + session events and
  ZERO raw frames containing B's id, while the control client on B got B's
  events; overview got both Sessions' session events and no transcript
  events; session view got A only; unsubscribe stopped A while the control
  kept receiving; a streaming turn sent start + text deltas then exactly one
  finalized assistant entry, and the JSONL holds it once with no delta record)

$ node --test --test-global-setup=test/global-setup.ts test/dashboard-lazy.test.ts
  3 Playwright tests pass (one-shot launch/overview skip the Session page;
  overview placeholders; Session page shows task tree/Plans/reviews and no
  transcript; pause/resume/Final approval work there; streaming shows the
  partial row then one final entry; daemon SIGKILL + restart reconnects,
  resyncs and shows every entry once — including the Interrupted result)

$ node --test test/dashboard-transcript-20k.test.ts
  20k transcript measurements: {"chromium":"161.0.8219.4",
  "firstRenderMs":121,"olderPageMs":19,
  "olderPages":[15,15,13,21,15],"scrollStepAvgMs":32.9,
  "scrollStepMaxMs":33.4,"renderedRows":17,"transcriptEntries":20000}
  (further runs: firstRenderMs 118–126, olderPageMs 8–28, older pages
   11–21 ms, scroll step avg 32.9–33.1 ms / max 33.5 ms, 17 rows every time)
```

**What is timed and the thresholds** (`test/dashboard-transcript-20k.test.ts`):

| Metric | Method | Measured (quiet host) | Threshold |
| --- | --- | --- | --- |
| `firstRenderMs` | **cold** new page, `page.goto` straight to the transcript route with the token in `localStorage` (via `addInitScript`), until `transcript-window[data-loaded=true]` and the entry `data-seq="20000"` are visible (includes navigation, bundle, the REST pages and paint) | 118–126 ms over 5 runs | **≤ 4000 ms** |
| `olderPageMs` | scroll the window to the top; time until `data-first-seq` changes from 19801 to 19601 (one `before=` page of 200 entries parsed, rendered, prepended) | 8–28 ms | **≤ 2000 ms** |
| the next 5 older pages | same, five times in a row (19601 → 18601) | 12–21 ms each | **≤ 2000 ms** each |
| `scrollStepAvgMs` / `scrollStepMaxMs` | 20 steps of 700 px up inside the page, each awaited two `requestAnimationFrame`s | avg 32.9 ms, max 33.4 ms (two frames ≈ 33 ms) | **≤ 200 ms avg, ≤ 600 ms max** |
| rendered rows | `[data-testid="transcript-entry"]` count at any point (initial, after each older page, during scroll) | 17 | **≤ 80** |

The test is a **built bundle** (vite production build, served by the daemon),
not the Vite dev server, and a fresh Chromium page per run. The numbers are
sanity bounds on a shared host, **not a benchmark**: the host's load varies
(these tickets saw the suite stretch 2–3× at load 5), so the thresholds are
set roughly 6–100× above the quiet-host measurements; the meaningful check is
the scale of the numbers (20 000 entries: first paint in ~0.1 s, 17 DOM rows,
one older page in ~20 ms, no request reading the whole transcript).

**Seeding the 20 000 entries.** There is **no** endpoint or environment hook:
`test/helpers/seed.ts` writes a `completed` Session row and the
`worker`/`reviewer` JSONL files into a temporary `PAT_A_MAT_HOME` with the
daemon's own `FactoryStore` + `TranscriptWriter` before the daemon starts. A
`completed` Session is never recovered, so the daemon needs no Podman image or
Container for this test.

Suite size and time: **224 tests, 224 pass** on four consecutive full runs
(`node --test --test-concurrency=2`, real rootless Podman; 212 s, 260 s, 337 s
and 366 s on this host as its load varied — 3.5 to 6 min; 200 existing tests
of tickets 01–10 unchanged + 24 new: 6 transcript paging, 9 events-hub unit, 3
real-WebSocket, 2 streaming unit, 3 dashboard-lazy browser, 1 20k browser). `cd v1 && npm test`: 229 pass. After the run `podman ps -a` and
`podman images` were empty, no `/tmp/pat-a-mat-*` directory, no daemon or
`sleep` process and no fuse mount was left.

- **11:** the three-level lazy Dashboard, one WebSocket with per-view
  subscriptions, cursor-paged transcripts. Decisions worth a human look:
  - **WS library and auth (`docs/adr/0005-dashboard-live-events-and-cursor-paging.md`).**
    `ws@8.23.4` is a new root dependency for the server side (it was already
    in the tree transitively); `@types/ws` is a dev dependency. The token is
    the **first frame** (`{type:"auth", token}`); the upgrade request carries
    no credentials and a `?token=` query is ignored. Bad/absent auth (or
    anything else sent first) is answered with `{type:"error", code:"unauthorized"}`
    and close code **4401**; `auth` is due within 5 s; daemon shutdown closes
    with **1001**; a client congested for 30 s is closed with **1008**.
    Plain HTTP to `/api/events` is 401 without the token and 426
    `upgrade_required` with it (new error row in `api.md`).
  - **Protocol shapes** are typebox schemas shared by the daemon and the
    docs (`EventView`, `EventClientMessage`, `EventServerMessage`,
    `FactoryEvent`) and mirrored in `web/src/api.ts` (the web app does not
    import daemon code). Client frames: `auth`, `subscribe {view}`,
    `unsubscribe {view}`; the server acks with `subscribed`/`unsubscribed` and
    refuses an unknown Session/Slot subscription with `not_found`.
  - **Event list:** `session` (the whole Session record: status, paused,
    Agents, error, Secrets names, skills), `transcript.entry` (one finalized
    entry), `transcript.delta` (`start` / `delta` with `field: text|thinking`
    and incremental `text` / `reset`). Tool-call argument deltas are not
    forwarded (the final entry carries them); partial tokens are never
    written to JSONL.
  - **Scoping:** `overview` gets `session` for every Session and never
    transcript content; `session` gets `session` for its Session only; a
    `transcript` view gets `transcript.entry`/`transcript.delta` for that
    exact Session+Slot and `session` events for its Session (the header).
  - **Backpressure/resync:** per-connection queue bounded at 256 frames or
    1 MiB while the socket's `bufferedAmount` is over 1 MiB; overflow drops
    the queue, drops further events until drained, then sends
    `{type:"resync", lastSeq}` (the last frame actually delivered). Event
    frames carry a per-connection `seq` from 1 so a gap is detected too. On
    reconnect the browser sends `auth` and all subscriptions again and
    refetches from REST (`after=<last entry seq>` for a transcript; 0.4 s
    doubling to 4 s reconnect backoff). **No event replay across reconnects**
    — deliberately, per ADR-0005.
  - **Transcript paging:** `after`/`before` are `seq` cursors, mutually
    exclusive; no cursor = oldest page (existing callers unchanged); `limit`
    default 200, **clamped to 500** (a larger number is not an error any more,
    a non-positive or non-numeric one is 400 — the old 1..1000 range and the
    400 for `limit=2000` changed; no existing test depended on it). The page
    gained `prevCursor`, `hasMore`, `hasOlder`, `index`, `lastSeq`.
  - **Transcript index:** in-memory per file, validated by inode + size +
    mtimeNs; grows incrementally on appends; re-indexes on truncation,
    replacement or in-place rewrite. 20k entries (7.7 MB): index build ~32
    ms, page ~1–2 ms, append scan only the appended bytes (measured in the
    unit test). LRU cap 128 transcripts.
  - **One-shot sessions skip the Session page** by navigation: the launch
    form and the overview row open `#/sessions/<id>/agents/<slot>` directly
    for `workflow: "one-shot"` (slot = the `working`/`queued` Agent, else the
    first); the transcript page shows no Session link for a one-shot. The
    Session page itself still exists and renders on a direct
    `#/sessions/<id>` link (for review and for T19/T20's workflows), with a
    note that a one-shot Session opens to its transcript.
  - **No Dashboard polling remains**; the three session views load once over
    REST and follow the WebSocket. `SessionsView`, `SessionView` and
    `TranscriptView` were rewritten; Providers/Environments/Secrets/Skills/
    Settings were already fetch-once. All existing dashboard tests pass with
    **no assertion changes** — the transcript page now carries the Session
    controls (`session-status`, `pause-session`, `resume-session`,
    `abort-session`, `give-final-approval`, `export-session`, `session-secrets`)
    and the Agent tabs reuse `agent-link-<slot>`.
  - **New web dependencies:** `@tanstack/react-virtual@3.15.4` (windowed
    transcript list) and `ws@8.23.4` (root, server side).
  - **Faux script addition:** optional top-level `"tokensPerSecond"` paces
    faux chunks so streaming tests observe partial tokens over time (test
    seam; documented in `api.md`).
  - **Cost and disk placeholders:** the overview shows `—` with "not tracked
    yet" (`session-cost`, `session-disk`); T13/T14 replace them.
  - **Review section:** the Session page's `reviews` section is derived from
    the Session status (`reviewSummary`) and points at the reviewer's
    transcript; there is no stored review-round list yet (T20's extension
    point), and the page loads no transcript content.

### 12 acceptance demo

Run by `npm test` (and by hand against the sandbox). Everything below was
observed on this host (`Pop!_OS 24.04`, Node 26.15.1, rootless Podman 4.9.3,
faux Provider only):

```
$ node --test --test-global-setup=test/global-setup.ts test/idle-monitor.test.ts
  8 tests pass (one timer for all idle Agents and none left after; a repeated
  markIdle keeps the idle spell; clear cancels; isIdle second look; the grace is
  read fresh and reconfigure applies a shorter one; close clears; a failing
  stop is logged and does not stop the others; the Setting's default 600 s,
  bounds 0.1–86400 s and absent-field semantics over the service and the HTTP
  API; an in-process Factory has one idle timer, 600 s by default)

$ node --test --test-global-setup=test/global-setup.ts test/container-lifecycle.test.ts
  8 tests pass (acceptance path with a 2 s grace: worker writes
  note.txt, submits; Session awaiting final approval with no Container up;
  human message wakes the worker -> Container up, `container: running`, a
  lingering `sleep 301` runs; after the grace `podman ps -a` shows no Container
  and `container: stopped` while the Session is still awaiting final approval;
  a second human message restarts a NEW Container (different `podman inspect`
  id) with the SAME mounts; read_file returns "first line" and "second line",
  `/scratch/pid` survived, `/tmp/only-in-the-container.txt` is gone; Final
  approval completes and both messages have one transcript entry and
  `deliveredAt`; a human message to the REVIEWER at awaiting_final_approval
  whose turn runs write_file + bash: both tool results succeed (no "could not
  start the Container"), the Container goes running -> stopped, the write is in
  neither the export nor the flattened Sandbox, the Notes are gone after the
  turn, and Final approval completes with nothing left; a human message sent
  while the worker works: one `source: operator` / `purpose: human` entry,
  delivered after the opening task turn and before the worker's next turn and
  before the first nudge, with three nudges still allowed and the Session
  completing; a human message to an ABORTED Session is `409 invalid_state`)

$ node --test --test-global-setup=test/global-setup.ts test/dashboard-lifecycle.test.ts
  1 Playwright test passes (~5 s): the worker's `agent-container-worker` badge
  reads `container stopped` at awaiting final approval, the "Message this
  Agent" form sends a human message, the badge flips to `container running`
  from the `session` event over the WebSocket, the Operator message is labelled
  `Operator` in the transcript, and the Settings page shows 600 s and saves 1.5
  (the daemon's `GET /api/settings` then reports 1.5)
```

**Review fix (after the advisor's review of the first submission).** The first
submission's reviewer human turn was broken whenever its turn used a tool:
`#run` deletes the reviewer's Notes at acceptance, while the reviewer's
`ContainerSpec` keeps binding `<store>/notes/reviewer` at `/notes`, so the
Container could not start (`statfs …/notes/reviewer: no such file or
directory`) and every tool call failed. `#humanTurnView` now re-opens the
Notes for the turn (empty) and deletes them with the turn (decision above);
`test/container-lifecycle.test.ts` gained the regression test (confirmed to
fail with exactly that error without the fix, and to pass with it), the
mid-phase delivery test and the `409` for an aborted Session.

**Suite time.** 241 tests (224 from tickets 01–11 plus 17 new: 8 in
`test/idle-monitor.test.ts`, 8 in `test/container-lifecycle.test.ts`, 1 in
`test/dashboard-lifecycle.test.ts`) with `--test-concurrency=2`: **266 s** at
load ~0.2 for 239 tests before the review fix, **332 s** at load ~3.4 and
**454 s** at load ~5.3 for 241 tests after it (this host carried other users'
load during ticket 12; T11's 224-test suite measured 212 s at load ~1–2, so
the new tests add roughly 40–90 s). Two consecutive green full runs were made
before and again after the review fix (239/239 and 241/241 respectively); runs
at a load spike of 13–26 sometimes failed only in pre-existing
timing-sensitive tests (`provider-limits.test.ts`' 45 s `queued` waits and
`recovery.test.ts`'s 2.5 s crash window), each of which passed when re-run
alone.

**What was checked by hand** (`bin/pat-a-mat.ts serve` on a temporary
`PAT_A_MAT_HOME`, `PUT /api/settings {"idleGraceSeconds": 1}`):

```
POST /api/sessions {"prompt":"…","model":"faux/m1"}        -> 201, waits at awaiting_final_approval
podman ps -a --filter label=pat-a-mat.session=<id>           -> (empty: the worker's Container went with its Checkpoint)
POST …/agents/worker/messages {"text":"Append a line"}      -> 201 {"id":"hmsg_…","deliveredAt":null}
GET  …/agents/worker/messages                               -> one message, deliveredAt set after the turn
agent summary: {"slot":"worker","status":"idle","container":"running"} -> after the grace: "stopped"
podman inspect --format '{{json .Mounts}}' pat-a-mat-<id>-worker -> same Destination/Source/RW pairs before and after the restart, a new .Id
```

- **12:** Container lifecycle and human messages. Decisions worth a human look:
  - **Idle** = no model request in flight, no tool executing, not `queued` for
    a Provider slot, no live Jobs. Concretely: an Agent is busy for the whole
    `conversation.send`/`continue`, except while parked at the **pause gate**
    (then it is idle and its Container stops after the grace), and idle
    between phases (`awaiting_final_approval`, the Agent that is not working
    during the other's phase). A paused Session's Agents therefore stop after
    the grace, and resuming starts a new Container lazily. Recorded in `api.md`.
  - **"Stopped" = removed** (`podman stop` + `rm`): `podman ps -a` shows no
    Container for the Agent, its processes and its rootfs (incl. `/tmp`) are
    gone; every **mount** survives (Sandbox view, scratch, Notes, `/skills`,
    the Cache path views **and their uppers** — caches are discarded only when
    the Agent finishes, unchanged from ticket 08). A restarted Container gets
    a new id and the same mount set (asserted in the e2e test).
  - **Grace setting:** `Settings.idleGraceSeconds`, stored under
    `container.idleGraceSeconds`, default **600 s**, range **0.1–86400 s**,
    fractions allowed (so tests use fractions of a second). **No env
    override** (the brief suggested considering `PAT_A_MAT_IDLE_GRACE_MS`): the
    Settings API/Dashboard is the one configured path, and a change applies at
    once, also to Agents already idle (the Factory re-plans its one timer).
    `UpdateSettingsRequest` fields became optional (absent = keep), so
    `PUT {importRoots: [...]}` no longer clears the grace and `PUT {}` is valid.
  - **One timer per Factory**, never one per Agent: the `IdleMonitor` keeps the
    earliest deadline and clears its timer with the last idle Agent; it is
    `unref`ed and `Factory.close()` closes it, so SIGTERM exits promptly and a
    Session that ends before its grace leaves no pending stop (both asserted).
  - **Human message endpoint:** `POST /api/sessions/{id}/agents/{slot}/messages`
    `{text}` → `201 HumanMessage`; `GET` the same path lists them (pending and
    delivered). Allowed for any **non-terminal** Session — including a paused
    one (stored pending, delivered on resume) and `awaiting_final_approval`
    (wakes the Agent at once); a `completed`/`failed`/`aborted` Session is
    `409 invalid_state`; an unknown Session or Slot is `404`; empty/blank text
    or an unknown field is `400 invalid_request`.
  - **Human turn semantics:** in `awaiting_final_approval` the message wakes
    the Agent immediately; it runs one turn (as many model requests as its tool
    calls need) and the Session stays `awaiting_final_approval` before, during
    and after (Agent `working` → `idle`). **No control tool is legal** in that
    turn (`activeSlot = null`, `legal = []`), so a control call returns a
    `Correction:` and changes nothing; a model error fails the Session as
    usual. In a phase the message is delivered at the Agent's **next turn
    boundary**, after that phase's opening message and before any nudge, and it
    is not counted as a nudge; a message whose phase ends in a handoff stays
    pending for the Agent's next turn (delayed, not lost). The message reaches
    the Agent as a Factory message with `source: "operator"`, `purpose:
    "human"` (both new enum values) and the text wrapped with a
    `## Message from the Operator` heading (`src/sessions/human.ts`).
  - **Durability / exactly once:** the message row is written first
    (`human_messages`, migration 8, `delivered_at` NULL = pending) and is
    marked delivered only after its transcript entry was appended; the entry
    carries `humanMessageId`, and before delivering a pending message the
    Factory checks the Agent's transcript for that id — a crash in the window
    between the append and the mark delivers the message **once**, with no
    duplicate entry. A pending message of a Session that ends stays pending
    forever (`deliveredAt: null`): terminal Sessions take no more messages.
  - **A human message to the reviewer** at `awaiting_final_approval` gets a
    throw-away Overlay over the current Sandbox stack for the turn (its last
    Review view was discarded with its review round), removed with the turn;
    the worker's is its own Overlay, so everything it wrote is there. Work the
    worker writes during a human turn at `awaiting_final_approval` is **not**
    integrated (no Checkpoint is frozen): it is visible to the worker's
    Container (and survives Container stops) but is discarded when the Session
    completes — the same rule as unsubmitted Overlay work today.
  - **The reviewer's human turn also re-opens its Notes** (fixed after review;
    see the defect below). A reviewer `ContainerSpec` binds
    `<store>/notes/reviewer` at `/notes`, and `#run` deletes the Notes when the
    reviewer accepts the result — *before* `awaiting_final_approval` — so a
    Container started for a later reviewer turn could not start at all
    (`statfs …/notes/reviewer: no such file or directory`, every tool call in
    the turn failed). `#humanTurnView` now opens the Notes again for the turn
    (fresh and empty) and deletes them with it, in the same `release` that
    discards the throw-away Overlay. **Decision:** re-open and delete rather
    than drop or redirect the mount, because the Notes path is part of the
    reviewer's Container spec everywhere and a redirect would let the turn
    write into a directory the reviewer's contract says is gone. The reviewer
    therefore sees an empty `/notes` during such a turn and nothing it writes
    there outlives it. Regression test: `test/container-lifecycle.test.ts` →
    "a human message to the reviewer at awaiting_final_approval runs a turn in
    a throw-away view and fresh Notes, and leaves nothing behind".
  - **Observability:** `AgentSummary.container` (`running` | `stopped`) is a
    new required field of the Session's Agent summary; `ManagedContainer`
    reports start/removal through `onChange` and the Factory publishes a
    `session` event, so `session` events now also fire when a Container starts
    or stops. The Dashboard shows `agent-container-<slot>` on the Session page
    and next to the Agent tab on the transcript page, plus a "Message this
    Agent" form on the transcript page (story 13 in the Dashboard) and the
    `idle-grace-seconds` field on the Settings page.
  - **Schema:** `SCHEMA_VERSION` 8 (the new `human_messages` table). Adapted
    existing assertions: `test/events-hub.test.ts` (synthetic Agents gained
    `container: "stopped"`) and three `deepEqual`s on `GET/PUT /api/settings`
    in `test/sandbox-sources-api.test.ts` (they now carry
    `idleGraceSeconds: 600`). Nothing was weakened.
  - **No ADR changed:** the Container lifecycle is the SPEC's process model
    ("Idle containers are stopped", stories 83–84); nothing in `docs/adr/` is
    contradicted, so no ADR was added.

- **13 (usage and cost) — every choice a later ticket or the human may want to
  revisit:**
  - **The formula.** Prices are the model metadata's `cost`, in USD per million
    tokens. `costMicros = input × input_price + output × output_price +
    cacheRead × cacheRead_price + cacheWrite × cacheWrite_price` — because a
    micro-USD is one millionth of a dollar, multiplying by 1e6 cancels the
    per-million division, so the product of tokens and price **is** the cost in
    micro-USD.
  - **Units and rounding.** Costs are stored and served as **integers in
    micro-USD** (`costMicros`; `1_000_000` = one dollar). The arithmetic is
    exact: each price is read as the decimal it is written as (via its own
    decimal string), summed as `BigInt` fractions, and rounded once to the
    nearest whole micro-USD, **halves away from zero**. A rollup is a sum of
    stored integers, so totals never drift, and the Dashboard divides by 1e6
    only to print.
  - **Cache price fallback.** A cache rate of **0** is charged at the model's
    **input** price for those tokens (a 0 in a catalog means "not published",
    not "free"; pi-ai's own cost calculation falls back the same way for cache
    writes). The rates actually applied are stored with the row, so a row
    explains its own cost. A price record with all four rates 0 is a free model:
    priced, cost 0.
  - **Unpriced models.** `ModelMetadata.cost: null` means unpriced: the request
    is recorded with its tokens and `costMicros: null`, counted in `requests`
    and in `unpricedRequests`, and adds no cost. Nothing is guessed. Concretely:
    `Session.usage = { requests: 2, unpricedRequests: 2, tokens: {…1310},
    costMicros: 0 }`; the overview's `session-cost` reads `—` and
    `session-cost-note` reads `unpriced`; the Session page shows `—` with
    `(unpriced)`; the Usage page's `usage-total-cost` reads `—` with an
    `(unpriced)` note; a mixed group reads `$0.00525 (2 unpriced requests not
    included)`. Tested at the store level, the API level and in the browser
    (`test/dashboard-usage.test.ts` runs an unpriced Session before pricing the
    model).
  - **pi-ai's `usage.cost` is not used.** The estimate is always the Factory's,
    from the model's price; a Provider-reported billed cost is not read (a
    possible later refinement) and Anthropic's 1-hour cache-write rate
    (`usage.cacheWrite1h`) is ignored (all cache writes go at the cache-write
    rate).
  - **What counts as a billable request.** One row per finalized assistant
    message that reports **at least one token** in any of the four categories.
    A failed attempt that reports no usage (a 429, a transport error) records
    nothing; a retry that answers records its own row; a Provider that reports
    usage for a failed or partial stream is recorded as reported; a request the
    pause gate refused records nothing. The faux Provider's error and aborted
    turns now report **zero** usage unless the script sets `usage` on them, so
    the rule is testable (`test/usage-e2e.test.ts` retry test).
  - **Row keying and idempotence.** `request_key = "transcript:<transcript
    entry id>"` is the primary key (`ON CONFLICT DO NOTHING`); a replayed
    transcript never re-records (recovery replays from `history`, which does
    not call `onMessage`) and a repeated key is a no-op. Two crash tests.
    Auxiliary calls (ticket 26+) choose their own stable key (`aux:<id>`).
  - **UTC day.** A record's `day` is the UTC calendar day of its timestamp
    (00:00:00Z boundary), stored in the row so rollups need no time-zone maths.
  - **Timestamps.** A row's `at` is the transcript entry's `at` — when the
    daemon appended the finalized response — not the moment the request went
    out.
  - **Usage survives Session deletion.** `usage_records` has no foreign key to
    `sessions`; the Session id is a plain column. Asserted with a delete under
    `PRAGMA foreign_keys = ON`. Ticket 14's tombstones and purge build on this.
  - **Schema version.** `SCHEMA_VERSION` is **9** (migration 9 creates
    `usage_records` and four indexes: `session_id`, `agent_id`, `provider_id`,
    `day`).
  - **Where the price comes from at record time.**
    `ProviderService.modelPrice(providerId, modelId)` — the effective metadata
    `cost` (Operator override wins over the discovered catalog price), or
    `null` when the model row is missing or has no cost. The faux Provider's
    models have no row until the Operator/API adds one, so `faux/m1` is
    unpriced until then (that is what makes the unpriced path the default in
    tests).
  - **Adding a price editor to the Providers page** (beyond the letter of the
    ticket, so "prices the Operator enters" is reachable in the Dashboard): the
    model metadata editor gained four price fields and the model row shows the
    price it has; only a changed price is sent, so the existing metadata tests
    (which pin `contextWindow` only) keep their `overrides` assertions. The
    page still has **no** "add model" form — adding a model stays a `PUT
    /api/providers/{id}/models/{model}` (ticket 05's API, ticket 16's CLI).
  - **Overview total.** The overview sums the Sessions it lists (their
    `usage`), so it needs no extra request; it is labelled as the cost of those
    Sessions. `/api/usage` is the whole history. Ticket 14 may want the
    overview to read the report once Sessions can be deleted.
  - **Per-day ordering.** `byDay` newest day first; `byProvider`, `bySession`,
    `byAgent` ordered by id (Session id, Slot) so a report is stable.
  - **No new ADR.** Story 103 and the "Storage" decision already say SQLite
    holds usage; no decision in `docs/adr/` changed.

- **14:** Every choice the ticket left open, with the reason:
  - **The free-space probe seam** is `FactoryOptions.freeSpace` /
    `DaemonOptions.freeSpace` — an explicit constructor option — and nothing
    else: no setting, no environment variable, no API field swaps it, so a
    production Factory always measures the data directory's filesystem with
    `statfsProbe(home)` (`fs.statfsSync`, `bavail × frsize` = the figure `df`
    prints). `diskGuardIntervalMs` (option) shortens the 30-second loop for
    tests. This is how "an end-to-end test with a fake free-space probe" runs
    with real Podman, a real WebSocket client and a real browser.
  - **Threshold setting and units.** `diskGuardFreeBytes` in `Settings` /
    `PUT /api/settings`, stored under `disk.guardFreeBytes` as a JSON integer:
    whole bytes from 0 (the guard is off) to 1 PiB, anything else `400
    invalid_request`. The default is **10 GiB = 10 737 418 240 bytes** — the
    spec's "10 GB" read as the binary unit `df -h` and `du -h` print; that
    reading is written down in the schema, the API docs and the Settings page.
    The Settings page takes the number in GB (1024³ bytes) and converts.
  - **Guard semantics.** It looks once at daemon start (after `recover()`),
    every 30 s, and once right after a settings change — one timer, idempotent
    `arm()`, stopped by `Factory.close()` (asserted with a child daemon's
    SIGTERM exit). It acts on the **crossing** below the threshold: it pauses
    every Session whose status is not `completed`/`failed`/`aborted` (an
    already-paused one keeps its pause; an `awaiting_final_approval` one is
    paused too), raises one owner notice per crossing, and while active
    refuses a new launch with `409 disk_guard_active` (checked at the top of
    `Factory.launch`, so nothing is created). While it stays active it does not
    re-pause a Session the Operator resumed — the Operator is in control of
    their own disk. When free space recovers to the threshold the active flag
    clears, **nothing is resumed** and no notice is raised; the Operator resumes
    what they want (asserted, pending human messages included).
  - **Owner notices (the shape ticket 15 extends).** A new table
    `owner_notices` (migration 11) and `OwnerNotice = { id ("ntc_" + 12 hex),
    kind, title, message, sessionId | null, createdAt, readAt | null }`;
    `GET /api/notices` lists them newest first (`?unread=true` filters),
    `POST /api/notices/{id}/read` dismisses one (idempotent), notices are never
    deleted, and a `notice` event is delivered to **every** subscription of
    every view, which is how the Dashboard can show its banner on any page. Only
    one kind exists today (`disk_guard`, `sessionId: null`); T15 adds kinds to
    the union and extends the same record into the needs-you inbox, browser
    notifications and email. The disk guard's notice is for the owner only.
  - **Archived is a flag, not a status.** `SessionStatus` keeps its seven
    values; `Session.archived` + `archivedAt` mark an archive, so an archived
    Session still says how it ended (`completed`, `failed` or `aborted`) and its
    `finishedAt` is untouched. `finishedAt` was added because a Tombstone's
    dates ask for "completed" and nothing recorded it before: `setSessionStatus`
    sets it once, when the Session first reaches a terminal status.
  - **Allowed states: terminal only, for all three.** Archiving, deleting or
    purging a Session that is not over (`completed`/`failed`/`aborted`) is `409
    invalid_state`, with a message naming the status and saying to abort it
    first; a Session with a live run counts as not over. The alternative
    (pause-and-stop it for the Operator) would throw away a conversation the
    Operator did not end, and "transcripts, Plans, reports and statistics" only
    make sense for a finished Session. An **archived** Session is read-only:
    `pause`, `resume`, `abort`, `final-approval`, a human message and `GET
    .../export` are `409 invalid_state` mentioning "archived". Idempotence:
    archive → `200` with the same `archivedAt`; delete → `200` with the same
    Tombstone (`deletedAt` included), and deleting a tombstoned id whose row a
    crash left behind finishes the job; purge → `404 not_found` the second time
    (there is nothing left to name), and purging a deleted Session's id removes
    its Tombstone and usage records.
  - **What archive keeps, and `exports/`.** Archive removes the store's Layers,
    Overlays, views, Notes, `tmp/` and **`exports/`** (an export is a full copy
    of the Sandbox content — keeping it would keep the bytes archiving
    reclaims; download what you want first), plus the Cache path directories,
    each Agent's scratch and the `/skills` view. It keeps the transcripts, the
    Plans (`sessions/<id>/plans/`, where T19/20 should write them),
    `sessions/<id>/sandbox/store.json` (a few hundred bytes of archive record:
    when, which Layers, bytes freed — so a reopened store still knows it was
    archived and reports no Layers) and the Session record with its usage
    records. **Uploads** (`<data dir>/uploads`) are left alone by every
    retention action: they are the Operator's, not a Session's, and are counted
    in the storage report's `uploads` category instead of being auto-pruned.
  - **Tombstones: a table of their own (`tombstones`, migration 10)**, not a
    hidden Session row: the Session row is genuinely deleted (its Agents and
    human messages cascade) so `GET /api/sessions` and `GET /api/sessions/{id}`
    tell the truth (`404 not_found`), and a Tombstone is a plain record listed
    by `GET /api/tombstones` (no per-Tombstone route). Shape: `sessionId`,
    `workflow`, `model`, `title`, `project` (`null` today), `createdAt`,
    `finishedAt`, `archivedAt`, `deletedAt`, `outcome { status, error }`,
    `usage` (the `UsageTotals` totals as they stood at delete time), `prLinks` (`[]`
    today). **Title** = `sessionTitleOf(prompt)`: the first non-blank line,
    whitespace squashed, at most 120 characters with an ellipsis, `(no prompt)`
    for a blank prompt — and the full prompt is *not* kept, because delete
    removes what is not in the Tombstone's list. T30/31 fill `project` and
    `prLinks`; there is still no title field on a Session.
  - **Purge and usage history.** Purge deletes the Session's `usage_records`
    (`DELETE FROM usage_records WHERE session_id = ?`), so its totals leave
    `GET /api/usage` for good (both directions asserted through the API);
    delete keeps them, so the Usage page still lists a deleted Session's row
    (marked `tombstoned`) and the totals do not move. A purge is irreversible
    and that is said in the Dashboard's confirmation, in the API docs and in
    the Purge button's title.
  - **Hazard scan target and output.** A throw-away read-only fuse view of the
    **current Layer stack** (the store's existing mechanism), so nothing a scan
    does reaches the Sandbox — proven by fingerprinting the Layer tree (paths,
    modes, sizes, mtimes, contents) before and after, and re-verifying every
    manifest. A running Session's worker Overlay is not part of the stack, so
    hazards that exist only in unsubmitted work are not seen; that is why the
    scan is a pre-flight for a Session that is over, and it is documented. An
    archived Session, and one with no Sandbox, answer `{ repos: [],
    hasHazards: false }` (nothing to scan rather than an error); an unknown id
    is 404; a missing `git` is `503 git_unavailable`. Output is the store's
    `GitRepoHazards` per repository (path inside the Sandbox, the four lists, a
    per-repo flag) plus a report-level flag. **A warning only**: no retention
    route consults it and the Operator can confirm past it (asserted in the
    browser test).
  - **Host-side git hardening** (the advisor's condition, now a rule: no program
    a Sandbox repository names can run on the host, and no repository can make
    the scan read or write a directory outside the Sandbox): every scan
    invocation drops the host's git configuration, sets
    `GIT_CONFIG_GLOBAL=/dev/null`, **pins `--work-tree` to the repository's
    directory inside the throw-away view**, **overrides every `filter.<name>.clean`
    / `.smudge` / `.process` driver the repository's config names with the
    identity (`cat`, and an empty `process` value)** — the names are read first
    with `git config --name-only --get-regexp`, a command that runs nothing — and
    overrides the rest of the repository's config on the command line with
    `--no-optional-locks --no-pager -c core.hooksPath=/dev/null -c
    core.fsmonitor=false -c core.pager=cat -c core.sshCommand=false -c
    core.editor=false -c credential.helper= -c protocol.allow=never -c
    log.showSignature=false -c gpg.program=false -c
    status.showUntrackedFiles=normal -c status.submoduleSummary=false -c
    safe.directory=* -c core.attributesFile=/dev/null`; `findRepos` refuses a
    `.git` file whose `gitdir:` resolves outside the view (and the daemon logs
    the skip). **Both filter drivers and `core.worktree` were found as holes in
    review after the first submission** and are now refused and tested: the
    hostile fixture carries a committed `.gitattributes` over
    `filter.evil.clean`/`.smudge` and `filter.evilproc.process`, a copy scanned
    with all the hardening *except* the filter overrides does run the driver
    (so the override is what stops it), and a repository whose `core.worktree`
    names a host directory with a canary file never leaks the canary name while
    an unhardened `git status` does. `GIT_SCAN_CONFIG` and the git helpers are
    exported from `src/sandbox/store.ts` so later tickets can reuse them; the
    clone path in `src/sandbox/sources.ts` (ticket 07, ticket 30's business) is
    the other host-side git invocation and must get the same treatment.
  - **Storage report shape.** One `GET /api/storage` for everything (free
    space, the guard, the Factory's totals, every Session with its categories
    and Layers) rather than a second per-Session route; the Dashboard's overview
    and Session pages refetch it (coalesced at 200 ms) on session events
    instead of carrying disk numbers in `Session` events, because measuring is a
    file-system walk. Twelve Session categories in a fixed order, seven Factory
    ones; mounted view directories are skipped (counting them would double-count
    the Layers); per-Layer rows are the store's own `usage()` numbers, read
    through `openSandbox({ garbageCollect: false })` so a report never removes
    anything. `bytes` is apparent size and `diskBytes` allocated
    (`st_blocks × 512`), the same rounding `measureDir` uses. Environment images
    are **not** measured (they live in Podman's storage, outside the data
    directory) and nothing removes them; nothing removes an unused upload either.
    Every request walks every Session directory: fine for a machine's worth of
    Sessions, and R1 can cache it if a Factory ever holds hundreds.
  - **`session.removed` and `notice` are the two new event kinds** (no new
    channel, no new view kind): an archive needs no event of its own because
    the archived `Session` arrives as a `session` event; a delete or a purge
    sends `session.removed` to the overview, that Session's `session` view and
    its Agents' transcript views.
  - **Test-time fixture changes (nothing weakened).** `Session`'s three new
    required fields and the new setting meant additive edits to
    `test/events-hub.test.ts`, `test/idle-monitor.test.ts`,
    `test/sandbox-sources-api.test.ts` and `test/usage-cost.test.ts`'s schema
    version. `test/dashboard-lazy.test.ts`'s `session-disk` placeholder
    assertion ("—") became a real check: the cell's `data-bytes` is > 1024 and
    the size it prints agrees with that byte count; `session-layers-count` and
    `storage-free` are asserted too.
  - **No new ADR.** Nothing in `docs/adr/` is contradicted: ADR-0003 already
    named `usage()`, `export()`, `scanGitHazards()` and `archive()` as the store
    seam (ticket 14 implements them and hardens the scan), and ADR-0005's hub
    carries two more event kinds unchanged.


- **15:** Every choice the ticket left open, with the reason:
  - **One record type, not two.** Ticket 14's `owner_notices` table **became**
    the `notifications` table (migration 12: `ALTER TABLE owner_notices RENAME
    TO notifications`, then the new columns) instead of a second table beside
    it. An owner notice is a notification whose kind is owner-only
    (`disk_guard`, `crash`) and whose `session_id` is null; `GET /api/notices`
    is the owner-only filter of the same rows, so the ticket 14 contract is
    unchanged. `dedupe_key` has a unique partial index; a second notification
    with the same key returns the existing row and sends no email.
  - **Triggers, and what "blocked" means.** `final_approval_needed` on entering
    `awaiting_final_approval`, `session_finished` on `completed`,
    `session_failed` on `failed`, `disk_guard` per threshold crossing, `crash`
    when the running marker was left behind. **`aborted` notifies nobody** (the
    Operator did it). A Session is **blocked** when the Factory paused it —
    `paused` with a new `pauseReason` that is not `operator` (`disk_guard`
    today; `token_budget` is already a literal for ticket 22, and the type has
    room for ticket 31's "waiting for a human"). An Operator pause is not a
    block. A Session in `awaiting_final_approval` that the guard also paused
    gets its Final approval item and no blocked item (one item per Session, the
    actionable one). This is the smallest honest definition the current system
    supports; ticket 22 is expected to widen it.
  - **Dedupe keys.** `final_approval_needed:<sessionId>`,
    `session_finished:<sessionId>`, `session_failed:<sessionId>`,
    `session_blocked:<sessionId>:<reason>:<crossing>`,
    `disk_guard:<the crossing's activatedAt>`, `crash:<the marker's startedAt>`.
    One notification per transition for the Session's whole life. A daemon
    restart while free space is still below the threshold is a **new crossing
    for the new process** and raises one new disk-guard notice — the guard's own
    semantics; every Session transition (approval needed, finished, failed) is
    deduplicated across restarts, which is what the recovery tests prove.
  - **Recipients are resolved once, at launch.** `Session.recipients` holds the
    resolved list (the launch's list, or the Operator's address, or `[]` when
    no Operator address is configured). Changing the Operator's address later
    does not move a Session that has already been launched — recovery keeps
    exactly what the Session was launched with, and an email goes to exactly
    those addresses. A Session with no recipients still records its
    notifications (and the Dashboard still shows them); the email is recorded
    `skipped` with the reason.
  - **The guard's Session block is owner-only.** A disk-guard pause raises one
    `session_blocked` notification per Session it pauses, addressed to the
    **Owner** — the SPEC says the disk guard notifies the owner only, and the
    pause is the Factory's disk, not the Session's work. A block for a
    Session-level reason (ticket 22) will go to the Session's recipients.
  - **The inbox is derived, not stored.** `GET /api/inbox` computes the items
    from live Session rows (a `awaiting_final_approval` Session, a blocked
    Session) plus the unread owner notices; nothing is cached. That is what
    makes an item clear itself when the Session is approved, resumed, aborted,
    archived, deleted or purged, and what makes a stale item impossible after a
    restart. Item ids are `approval:<sessionId>`, `blocked:<sessionId>`,
    `notice:<noticeId>`; `POST /api/inbox/{id}/dismiss` dismisses an owner
    notice and answers `409 invalid_state` for a derived item (there is nothing
    to dismiss: it clears with its condition). A Session that is over is never
    an actionable item.
  - **The result in the email.** The worker's accepted result is the
    `submit_result` control call the reviewer accepted — the handoff the run
    holds in memory at the transition. Where no run holds it (Final approval
    given with no live run, a Session that could not be resumed), it is read
    back from the `worker` Slot's transcript (the last `submit_result` tool
    call) — a new `Session.result` field was **not** added, so the Session
    shape stays as it was apart from `recipients` and `pauseReason`. Bounds are
    documented and applied in `emailText` itself: report 4 000 characters,
    summary 400, artifacts 20 × 200, subject 200 on one line. The body is never
    stored. PR links join in ticket 31.
  - **Mail transport library and the fake seam.** `nodemailer@^10.6.8`, imported
    **lazily** inside `SmtpMailTransport.send` (a Factory that sends nothing
    never loads it; a test that selects the fake never constructs it).
    `secure: true` = implicit TLS on 465, `secure: false` = STARTTLS required on
    587; timeouts 10 s / 10 s / 30 s. The test-only fake is chosen **by the
    environment variable `PAT_A_MAT_MAIL_TRANSPORT` only** (`jsonl:<path>`,
    `none`, anything else = no transport plus a log line): it is not a setting,
    not an API field, so a production Factory cannot write mail to a file or
    skip mail by accident. `FactoryOptions.mailTransport` /
    `DaemonOptions.mailTransport` is the in-process seam for unit tests. The
    e2e points the SMTP settings at a closed local port (`127.0.0.1:1`) so an
    attempted connection would show as `failed`, and asserts `skipped` where the
    configuration cannot send.
  - **SMTP settings live in `GET/PUT /api/settings`** as `smtp` (one JSON record
    `notifications.smtp`), not on a route of their own: the Operator configures
    the Factory in one place, and `hasPassword` (read-only) reports the Secret
    without ever carrying it. The **password is the named Secret
    `SMTP_PASSWORD`** (`POST /api/secrets` / `PUT /api/secrets/SMTP_PASSWORD`),
    read by the mail transport with `secrets.values([...])` — never a grant.
    The Gmail preset is `smtp.gmail.com`, port 465, implicit TLS, username and
    From = the address; the Dashboard button fills those fields and the password
    field is write-only (`data-has-password` says whether one is stored).
  - **`crash` detection: a running marker file**, `<data dir>/daemon.running`
    (`{pid, startedAt, version}`), written **after** the port is listening and
    removed as the last thing a clean shutdown does. No pid liveness check (a
    reused pid would be a false negative) and no "started" flag in SQLite (a
    marker file is what an Operator can see and delete). A fresh data directory,
    a clean `SIGTERM` and the restart after it raise no notice; a `SIGKILL`
    raises exactly one at the next start, owner-only.
  - **The `notification` live event is broadcast to every subscription**, like
    ticket 14's `notice`: the header badge and the browser notifications must
    work on whatever page is open. It carries the notification record (which
    names its Session) and no transcript content. Ticket 14's `notice` event is
    kept unchanged for owner notices, so a disk-guard crossing publishes both
    (`notice` for the banner, `notification` for the badge and the browser
    notification). **One existing test was adapted for this:**
    `test/events-websocket.test.ts`'s raw-frame isolation assertion now exempts
    `notification` frames and additionally asserts that such a frame holds only
    the notification record; every other frame of a client subscribed to one
    Session still never mentions another Session.
  - **Browser notifications are opt-in per browser** (`localStorage`
    `pat-a-mat.browserNotifications`), requested only on the Operator's click,
    and shown only for `granted`. The Dashboard does not (and cannot) control
    what the OS shows: real OS notifications are the browser's job, and a
    browser without the `Notification` API simply shows none.
  - **Retention:** `delete` and `purge` remove the Session's notification rows
    (`DELETE FROM notifications WHERE session_id = ?`) and report
    `notifications` in the purge response; `archive` keeps them; owner notices
    are never removed. The inbox needs no cleanup of its own because it is
    derived.
  - **Schema version 12**, one migration (the rename plus the new columns), and
    additive fixture updates to `test/events-hub.test.ts`,
    `test/idle-monitor.test.ts`, `test/sandbox-sources-api.test.ts` and
    `test/usage-cost.test.ts` (nothing weakened).
  - **No new ADR.** Nothing in `docs/adr/` is contradicted: ADR-0005's hub
    carries one more event kind unchanged, and the store/secrets/notification
    choices follow ADR-0003 and ticket 09's Secret model.

- **16:** the CLI's shape and every decision the ticket left open (the commands
  are documented in `README.md` → "The command line" and in `--help`).
  - **Parser: hand-rolled, no new dependency.** `src/cli/parse.ts` reads the
    options of a command from the table in `src/cli/spec.ts`
    (`--flag value` and `--flag=value`, `--` ends the options, repeatable
    options keep every value in order, single-dash short options do not exist
    except `-h`). `node:util`'s `parseArgs` was not used: its errors and its
    handling of repeatables and positionals are not ours to word, and the
    table-driven help needed the option list anyway. **No package was added.**
  - **Connection resolution.** Base URL: `--url`, then `PAT_A_MAT_URL`, then
    `http://127.0.0.1:$PAT_A_MAT_PORT`, then `http://127.0.0.1:8787`; a URL
    without a scheme gets `http://`, a trailing slash is dropped, anything but
    http/https is refused (exit 1). Token: `PAT_A_MAT_TOKEN` when it is set and
    not blank, else `<data dir>/token` (the same home resolution as the daemon:
    `--home`, `PAT_A_MAT_HOME`, XDG default). **There is no `--token` option** —
    an argument is readable by every process of the machine, which is exactly
    what the token file with mode 0600 exists to avoid; the CLI says where a
    token comes from instead. The token is only ever an `Authorization: Bearer`
    header: never in a URL, never printed, never logged (asserted for argv,
    stdout and stderr of every CLI run in the e2e tests). One request waits at
    most 300 s (`REQUEST_TIMEOUT_MS`) so a hung daemon cannot hang the CLI
    forever; a real launch of a cold Environment can legitimately take minutes.
  - **`--model` is required, with no default.** The API requires it and the
    CLI invented no Provider: `launch` without `--model` is a usage error (2).
    `--workflow` defaults to `one-shot` (the only name in `WORKFLOW_NAMES`,
    derived from the `WorkflowName` union in `src/schema.ts`); an unknown name
    is refused by the CLI (exit 2) before anything is sent. `--environment`
    defaults to the daemon's `default` (the field is omitted when the flag is
    absent). `launch` does **not** wait: it prints `launched <id>:
    status=<status> paused=<yes|no>` (or the whole Session with `--json`) and
    exits — a `--wait`/follow mode is not in this ticket and would need the
    WebSocket or polling.
  - **`--source` flags.** `--source empty|clone|host-path|archive` names the
    kind; the kind's own flag supplies the value (`--clone-url` `[--clone-branch]`,
    `--host-path`, `--archive <file>`). Without `--source` the kind is inferred
    from the flag given (and is `empty` when none is), a flag that belongs to
    another kind is a usage error, and a missing value flag is a usage error.
    `--archive <file>` uploads the file through `POST /api/uploads?name=<basename>`
    and launches with `source.upload`; the upload id is reported on **stderr**
    (`uploaded N bytes as upl_…`) so stdout stays one parseable line.
  - **`message` argument order: `pat-a-mat message <session> <agent> <text>`**
    — the ticket writes `message <agent> "..."`, but a message must name a
    Session, so the Session comes first, then the Slot (`worker`, `reviewer`,
    or any Slot a later Workflow has), then the text. The text is variadic:
    every argument after the Slot is joined with single spaces, so
    `pat-a-mat message ses_x worker please check the tests` and the quoted form
    are equivalent. An unknown Slot is the daemon's `404 not_found`, a message
    to a Session that is over is `409 invalid_state` (both exit 1).
  - **Session id matching: exact id, else an unambiguous prefix** (documented in
    each command's help, in the top-level help's exit-code list and in the
    README). A prefix matching several Sessions is a usage error (exit 2) that
    lists the candidates; one matching none is passed to the API so the daemon's
    `404 not_found` is what the Operator sees (exit 1). Every client command
    resolves its id this way, which costs one extra `GET /api/sessions`.
  - **Output formats** (all asserted in the tests). Human lines are one line,
    `<verb> <session id>: status=<status> paused=<yes|no>` for `launch`, `pause`,
    `resume` and `abort`; `sent <message id> to <session id>/<slot>:
    delivered=<yes|no>` for `message` (`no` while the message is pending — the
    201 answer comes before delivery); `exported <file>: <bytes> bytes, sha256
    <hex>` for `export`; a padded table with a header line for `ls`
    (`ID STATUS PAUSED MODEL COST TOKENS PROMPT`), `no Sessions` when there are
    none, and `unpriced` / `$0.000123 (+2 unpriced)` for costs (ticket 13's
    wording). `--json` prints the API's own record (Session, HumanMessage,
    `{sessions: […]}`) or `{sessionId, file, bytes, sha256}` for `export`.
  - **Export:** the default file is `pat-a-mat-<session id>.tar` in the current
    directory, the id sanitised to `[A-Za-z0-9._-]` (a UUID-style id is
    unchanged) so a future id format can never steer the path; `--out <file>`
    overrides. The bytes are piped from the response stream into a hash
    transform and a write stream (`Readable.fromWeb` + `pipeline`), never
    decoded as text; the CLI compares its own SHA-256 with the daemon's
    `X-Export-Sha256` header and, if they differ, deletes the file and exits 1.
    A failed export leaves no file behind. `-` (stdout) is not supported.
  - **Help is generated from the command table.** `pat-a-mat --help` lists every
    command with its synopsis and one-line description, the `serve` options, the
    connection options, the environment and the exit codes;
    `pat-a-mat <command> --help` (and `pat-a-mat help <command>`, the same text)
    lists the command's arguments, options, connection options and notes. The
    command table now includes `help` itself. Ticket 02's help assertions still
    pass unchanged, and `serve --help` is generated from the same table.
  - **No new ADR.** ADR-0001…0006 are untouched: the CLI is a client of the
    documented REST API (SPEC's "The CLI uses the same API"), introduces no
    state, no route and no service.

### 16 acceptance demo

Run by `npm test` (and by hand against the sandbox). Observed on this host
(`Pop!_OS 24.04`, Node 26.15.1, rootless Podman 4.9.3, the faux Provider only,
a temporary `PAT_A_MAT_HOME`):

```
$ node --test test/cli.test.ts
  17 tests pass (~12 s): the five ticket 02 tests unchanged, the command table
  pinned to the documented command set, --help / <command> --help / help
  <command> covering every command, argument, option and description, argument
  parsing (inline `=`, `--`, repeatable options), 21 wrong-command-line cases
  (exit 2, nothing on stdout), URL and token resolution, the cost and prompt
  formatting and the export file name

$ node --test test/cli-e2e.test.ts
  4 tests pass (~17 s quiet, ~80 s at load 6):
  - a faux Session driven entirely through the CLI: launch --prompt-file →
    `launched ses_…: status=worker_working paused=no`; ls (table + --json);
    pause while the worker's first model request is in flight (`paused …:
    paused=yes`, the faux trace still shows exactly one request and no
    submit_result while paused); message (201, deliveredAt null: pending);
    resume; awaiting_final_approval with the pending message delivered
    (transcript entry source operator / purpose human, deliveredAt set);
    a second message that wakes the idle worker; export (SHA-256 equal to the
    CLI's printed hash, to the file's hash and to the daemon's
    X-Export-Sha256, tar holds notes.txt; the default pat-a-mat-<id>.tar in
    cwd is the same archive, and both files are removed); abort (`aborted …`,
    no Container left, pausing it afterwards is exit 1 invalid_state);
  - launch with --source empty | clone (--clone-url/--clone-branch) | host-path
    (inside the Import roots; outside is exit 1 import_root_denied) | archive
    (uploaded by the CLI, `uploaded N bytes as upl_…` on stderr, upload
    consumed), --skill, --secret, --recipient ×2, --environment default,
    --workflow one-shot, --auto-approve, --json (one JSON document), and the
    refusals unknown_secret / unknown_skill / invalid_recipient /
    environment_not_built / unknown_environment / a missing prompt file, none
    of which creates a Session (exactly 6 Sessions exist);
  - exit 1 for not_found (404), unauthorized (401, the bad token echoed nowhere),
    a missing token, an unreachable Factory, and exit 2 for an ambiguous
    Session id prefix (both candidates named) — while the shortest
    distinguishing prefix resolves to exactly one Session; PAT_A_MAT_TOKEN and
    the --url/--home flags work as well as the environment;
  - ls with no Sessions prints `no Sessions`; a failed export writes no file;
  - every run of every test: the token is in no argv, no stdout and no stderr
```

The same path by hand (the output below is the real thing):

```
$ pat-a-mat ls
no Sessions
  (exit 0)
$ pat-a-mat launch --prompt Write notes.txt --model faux/m1
launched ses_af3add5e4a9b: status=worker_working paused=no
  (exit 0)
$ pat-a-mat ls
ID                STATUS                   PAUSED  MODEL    COST      TOKENS  PROMPT
ses_af3add5e4a9b  awaiting_final_approval  no      faux/m1  unpriced  7825    Write notes.txt
  (exit 0)
$ pat-a-mat pause ses_af3a
paused ses_af3add5e4a9b: status=awaiting_final_approval paused=yes
  (exit 0)
$ pat-a-mat ls
ID                STATUS                   PAUSED  MODEL    COST      TOKENS  PROMPT
ses_af3add5e4a9b  awaiting_final_approval  yes     faux/m1  unpriced  7825    Write notes.txt
  (exit 0)
$ pat-a-mat resume ses_af3a
resumed ses_af3add5e4a9b: status=awaiting_final_approval paused=no
  (exit 0)
$ pat-a-mat message ses_af3a worker Please add more.txt
sent hmsg_7a8f3e4fd6ec to ses_af3add5e4a9b/worker: delivered=no
  (exit 0)
$ pat-a-mat ls
ID                STATUS                   PAUSED  MODEL    COST      TOKENS  PROMPT
ses_af3add5e4a9b  awaiting_final_approval  no      faux/m1  unpriced  10559   Write notes.txt
  (exit 0)
$ pat-a-mat export ses_af3a --out sandbox.tar
exported /tmp/pat-a-mat-demo-s5Su/sandbox.tar: 2048 bytes, sha256 928b2b228d554828f088ca06e2f0275a02eaf402a64bfce74261515c8f9ae340
  (exit 0)
notes.txt
$ pat-a-mat abort ses_af3add5e4a9b
aborted ses_af3add5e4a9b: status=aborted paused=no
  (exit 0)
$ pat-a-mat ls
ID                STATUS   PAUSED  MODEL    COST      TOKENS  PROMPT
ses_af3add5e4a9b  aborted  no      faux/m1  unpriced  10559   Write notes.txt
  (exit 0)
$ pat-a-mat pause ses_000000000000
pat-a-mat: not_found: no Session ses_000000000000 (HTTP 404)
  (exit 1)
$ pat-a-mat launch --prompt No model.
pat-a-mat: launch needs --model <provider/model> (e.g. --model faux/m1)
Usage: pat-a-mat launch (--prompt <text> | --prompt-file <file>) --model <provider/model> [options]
  (exit 2)
$ pat-a-mat ls --json
{"sessions":[{"id":"ses_af3add5e4a9b","workflow":"one-shot", … the whole Session record …}]}
  (exit 0)
```


- **17:** the service file, the data directory rule and the first-run setup —
  every choice the ticket left open:
  - **The unit's and the plist's fields.** systemd user unit
    (`~/.config/systemd/user/pat-a-mat.service`, or
    `$XDG_CONFIG_HOME/systemd/user/…`): `[Unit] Description=…`, `[Service]
    Type=simple`, `ExecStart=<node> <bin/pat-a-mat.ts> serve`,
    `Environment=PAT_A_MAT_HOME=<resolved data dir>`, `Restart=on-failure`,
    `RestartSec=5`, `[Install] WantedBy=default.target`, plus two `#` comment
    lines saying what wrote the file. launchd agent
    (`~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist`, label
    `dev.pat-a-mat.daemon`): `ProgramArguments` `[node, bin, serve]`,
    `EnvironmentVariables { PAT_A_MAT_HOME }`, `RunAtLoad` true, `KeepAlive
    { SuccessfulExit: false }` (restart on failure, not after a clean
    shutdown — the same rule as `Restart=on-failure`),
    `StandardOutPath`/`StandardErrorPath` = `<data dir>/logs/daemon.log`.
    No `WorkingDirectory`, no `Documentation=`, no `After=`/`Wants=` in the
    user unit (a user manager has no `network-online.target`, and
    `systemd-analyze verify` would warn).
  - **`PAT_A_MAT_HOME` is always written into the file, resolved absolute** —
    even when it came from the XDG default — rather than only when the variable
    was set. Reason: the service must serve the data directory the command was
    given; a user manager's environment is not the shell's. A path with a space
    or a quote is quoted for systemd (`systemdQuote`) and XML-escaped for
    launchd (`xmlEscape`).
  - **Enabling is narrow and never needs root.** `systemctl --user daemon-reload`
    then `systemctl --user enable --now pat-a-mat.service` on Linux;
    `launchctl bootstrap gui/<uid> <plist>` on macOS. Only when the file was
    written to the platform's own service directory: `--target-dir`, `--print`
    and `--no-enable` never enable anything. **When the service manager cannot
    be reached** (no systemd user session, as in this container) the file stays
    written, the two commands go to stderr, and the command **still exits 0** —
    its job (write the file) succeeded. Exit 2 is a wrong command line, exit 1 a
    file that could not be written.
  - **`install-service` flags:** `--home <dir>`, `--platform <linux|darwin>`,
    `--target-dir <dir>`, `--print`, `--no-enable`. `--platform` exists so a
    Linux host can generate the plist (the snapshot test needs it) and a script
    can target the other platform. `--print` writes the exact file text to
    stdout and touches nothing at all (not even `<data dir>/logs`); the darwin
    path creates `<data dir>/logs` because launchd will not. The command takes
    no connection options and no `--json` (`daemon: false` in the table).
  - **The data directory rule was already one function** (`resolveHome`); the
    audit found **one real gap**: `defaultHome` used `os.homedir()`, which reads
    `process.env.HOME` and ignored the `env` it was handed. It now reads `HOME`
    from that env (`homeDirectory`), so `resolveHome(undefined, { HOME })` is
    deterministic and the service file, the daemon and the CLI agree in a test
    that passes a synthetic environment. Nothing else in the code base wrote
    outside the data directory (the only exceptions remain Podman's own storage
    and the `pat-a-mat-env-build-*.lock` file in the system temp folder).
  - **`needed` is derived, and a completion marker is the second half.**
    `needed = (no setup.state record) && !(a Provider other than the built-in
    faux one has hasKey && at least one Environment has built)`. A configured
    data directory therefore skips the flow without any record (an Operator who
    configured it through the API or CLI never sees the wizard), and a fresh one
    always shows it. Finishing or skipping writes `setup.state` =
    `{ completedAt, skipped, podmanOk }` into the settings table — `podmanOk`
    records whether the Podman check passed at that moment. The completion is
    recorded through `POST /api/setup/complete` (`{ skipped?: boolean }`).
  - **The Dashboard redirect happens once per unlock and only from the
    overview**: `GET /api/setup` is fetched after the token is accepted, and
    the page goes to `#/setup` when `needed` is true **and** the URL fragment is
    empty. A deep link (`#/sessions/<id>`, `#/providers`) is left alone. 14
    existing Dashboard tests in 13 files were adapted with one
    `completeSetup(daemon)` call each (no assertion changed, nothing weakened);
    `test/setup-browser.test.ts` covers the redirect itself.
  - **The Podman check: five checks, no `podman info`.** `podman` (`<binary>
    --version`, the binary being `PAT_A_MAT_PODMAN` or `podman`), `rootless`
    (the Factory's uid is not 0), `subuid` (`/etc/subuid` and `/etc/subgid` have
    a range for the user; on macOS "not needed — the Podman machine maps ids"),
    `fuse` (`/dev/fuse` + `fuse-overlayfs` on PATH; on macOS likewise),
    `storage` (Podman's rootless storage directory is writable). Each failed
    check carries a remediation naming the fix (install commands per distro and
    for macOS, `usermod --add-subuids/--add-subgids` + `podman system migrate`,
    installing `fuse-overlayfs` / `--device /dev/fuse`, fixing permissions or
    `podman system reset --force`). `podman info` was deliberately not run: it
    takes 0.84 s on this host and `GET /api/setup` is read on every Dashboard
    load; the storage *driver* is therefore not reported (a later ticket can add
    it to `POST /api/setup/check`). Every failing check has non-empty
    remediation and every passing one an empty remediation (asserted).
  - **A failing Podman check does not block the Operator** — the recommendation
    in the ticket. The wizard shows every failed check with its remediation,
    offers **Check Podman again** (`POST /api/setup/check`), and **Finish setup**
    and **Skip for now** stay enabled; the outcome is recorded (`podmanOk:
    false`). Covered by `test/setup-api.test.ts` (the API) and
    `test/setup-browser.test.ts` (the page).
  - **The Git identity step cannot be done yet** (`optional: true`, `done: false`,
    nothing stored): its text says the bot account and its token (a Secret)
    arrive with the GitHub integration and Projects (ticket 30). Skipping it
    does not block completion. The word "placeholder" is avoided on purpose:
    the glossary reserves it for a **Slot**.
  - **`install-service` is not an API route** and there is no setup step for it:
    the ticket calls for a CLI command, and the Dashboard's Settings page links
    to the README's section instead.
  - **The wizard's Provider form adds a catalog Provider only** (the catalog
    select + a write-only key field); a custom OpenAI-compatible endpoint stays
    on the Providers page. The Environment step builds the Environment with id
    `default` (else the first one it finds) and streams the build log.
  - **No new ADR.** Nothing in `docs/adr/` is contradicted: the service file is
    a deployment detail, the setup state is one settings record (like tickets
    12/14/15's settings), and no route or service seam changed shape.

### 17 acceptance demo

Run by `npm test`, and by hand on this host (Pop!_OS 24.04, Node 26.15.1,
rootless Podman 4.9.3, `systemd-analyze` 255, Python 3.12, no `launchctl`):

```
$ node --test test/service-unit.test.ts
  7 tests (~0.15 s): the systemd unit and the launchd plist match their exact
  text; a path with a space/&/quote is quoted for systemd and escaped for
  launchd; python3's plistlib reads both plists back to the exact paths;
  `systemd-analyze verify` on a unit generated into a temp dir exits 0 with no
  output; the service paths and the PAT_A_MAT_HOME resolution; no token or
  Secret value (and not even the words "token"/"secret") in the generated text

$ node --test test/service-install.test.ts
  9 tests (~2.7 s): --print writes nothing (not even the unit directory) and
  never calls systemctl; --target-dir writes <dir>/pat-a-mat.service (mode
  0644, idempotent) and never calls systemctl; the default path under a temp
  XDG_CONFIG_HOME writes $XDG_CONFIG_HOME/systemd/user/pat-a-mat.service and
  calls `systemctl --user daemon-reload` then `--user enable --now
  pat-a-mat.service` (recording stub on PATH); a failing systemctl leaves the
  file, prints the two commands on stderr and exits 0; --no-enable calls
  nothing; --platform darwin with HOME=<tmp> writes
  <tmp>/Library/LaunchAgents/dev.pat-a-mat.daemon.plist, creates <data
  dir>/logs and calls `launchctl bootstrap gui/<uid> <plist>`; --target-dir
  --no-enable never calls launchctl; wrong command lines are exit 2 and write
  nothing; --help documents every option. The real ~/.config/systemd/user and
  ~/Library/LaunchAgents are snapshotted before and after and unchanged (the
  suite's global teardown also fails the run if they ever change).

$ node --test test/setup-api.test.ts
  4 tests (~6.7 s): a fresh data directory reports needed: true, the four
  steps, missing: ["provider","environment"] and the Podman check (5 checks,
  podman 4.9.3); a configured data directory (a catalog Provider with a fake
  key + a built default Environment) reports needed: false with no completion
  record, and completing the flow records completedAt/skipped/podmanOk and
  survives a restart; a daemon with PAT_A_MAT_PODMAN=/nonexistent/… reports
  podman.ok false with a remediation on every failed check and still lets the
  Operator complete; 405/404/400/401 on the routes.

$ node --test test/setup-browser.test.ts
  2 tests (~5.9 s, Chromium): a fresh data directory lands on #/setup, shows
  the Podman checks, adds a catalog Provider with a fake key (masked, the key
  nowhere in the page), builds the default Environment with its log streaming,
  shows the Git identity step ("Not built yet … ticket 30"), and Finish setup
  opens the overview;
  reload, Settings' "Open the setup flow" and a second daemon on the same
  data directory all behave; a failing Podman check shows the install
  remediation and Skip for now still finishes (skipped: true, podmanOk: false).

$ node --test test/pat-a-mat-home.test.ts
  3 tests (~2.3 s): one resolution rule; a daemon on a temp PAT_A_MAT_HOME
  writes only inside it (factory.db, token 0600, secrets.json 0600,
  environments/) and the CLI finds its token through PAT_A_MAT_HOME; the
  unit and plist carry the resolved directory for PAT_A_MAT_HOME, --home, an
  XDG_DATA_HOME and the plain default.

$ TMPDIR=/dev/shm/tmp npm test          # the whole suite
  343 tests, 343 pass, 0 fail, 0 skipped — four times: 333 s at load ~3, then
  154 s, 155 s and 160 s at load ~1.5–2 (the last after the final change). (TMPDIR was on
  the 62 GiB tmpfs because this host's root filesystem had under 10 GiB free;
  see the note in "Notes for later tickets" → 17. Earlier runs on the same
  code: 342/343 with the pre-existing test/secrets-redact.test.ts millisecond
  flake, now fixed; and three runs lost to the host's filesystem filling to 0
  bytes: 409 disk_guard_active on every Session launch, then ENOSPC.)

$ cd v1 && npm test
  229 tests, 229 pass.
```

### R1 acceptance demo

Nobody can review M1 in one sitting, so this is the short version of what to
run and what to look at, plus the exact numbers R1 measured.

**The tests, from a clean tree** (this host: Pop!_OS 24.04, Node 26.15.1,
rootless Podman 4.9.3, Chromium 161 from Playwright 1.66.1; the host is shared,
so its load is recorded with every run):

```
$ npm run typecheck
  silent (tsc --noEmit for the daemon and the Dashboard)

$ TMPDIR=/dev/shm/tmp npm test            # v2, 347 tests in 66 files
  run 4:  347 pass, 0 fail — 155.0 s at load 0.05–3.3   (clean tree at that commit)
  run 5:  347 pass, 0 fail — 153.2 s at load 0.4–1.9    (with the docs of this goal)
  run 6:  347 pass, 0 fail — 153.7 s at load 0.7–1.9
  run 7:  347 pass, 0 fail — 155.7 s at load 0.6–2.3    (the submitted tree,
          after the review's follow-up: the last dead exports removed)
  after each: no Containers, no new images, no /tmp residue,
  no daemon processes, no FUSE mounts left

$ cd v1 && npm test
  229 pass, 0 fail — 2.0 s

$ bash scripts/v2/check-glossary.sh
  check-glossary: 197 files checked, no avoided term found
```

**Flakiness, before and after** (honest record): ticket 17 measured the suite
at 343 tests, green four times (333 s, 154 s, 155 s, 160 s) but **only** with
`TMPDIR` on a filesystem with room to spare, and failing wholesale
(`409 disk_guard_active` on every launch) whenever the temp filesystem had less
than the disk guard's 10 GiB free — three runs and one ENOSPC in that ticket.
At load 22–35 the timing-sensitive files flaked (`container-lifecycle`,
`idle-monitor`, `dashboard-lazy`, `notifications-e2e`). After R1: the suite was
run green **five times in a row** on the changed code (run 3: 347 tests in
211 s at load 2–6; run 4: 155 s; run 5: 153 s; run 6: 153.7 s; run 7 on the
submitted tree: 155.7 s), with the test daemons' guard
capped so the host's free space cannot decide the outcome, and with the
poll deadlines fixed rather than raised blindly. No assertion was removed or
loosened; the isolation assertions in `test/events-websocket.test.ts` and the
`events-hub` unit tests were **strengthened** (see the `inbox` view below).
The remaining failure mode at extreme host load is Podman itself being slow,
which shows as a `waitFor` timeout with the last error printed.

**The manual smoke run** (ticket: "the smoke run is described step by step in
`docs/v2/smoke-test.md` and works when followed"): performed for real with
`node scripts/v2/smoke-run.mjs` against a fresh data directory, the faux
Provider and Chromium — every step in `docs/v2/smoke-test.md` "The run
recorded for R1" passed, from the first-run setup to the archived Session.
The write-up is the step-by-step list a person can follow by hand, with the
commands, the faux script, and what success looks like at each step.

**What R1 changed** (all of it review, none of it a new feature):

| Area | Before | After |
| --- | --- | --- |
| test daemons on a full host disk | guard active, every launch `409 disk_guard_active` | `PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES` cap (1 MiB, test-only; the Setting and the report untouched) |
| poll deadlines | 60 s `waitFor`, 20 s daemon start, 3 s `until`, 45 s `waitForQueued` | 120 s, 60 s, 10 s, 90 s — condition waits, no fixed sleep before a positive assertion |
| notifications | broadcast to every subscription (ticket 15), breaking per-view isolation | the `inbox` view (ADR-0006); stronger isolation assertions |
| `daemon.close()` | removed `<home>/daemon.running` unconditionally | removes it only when it is this daemon's |
| dead code | 11 unused exports and 9 unused imports | removed (nothing referenced; no seam named for 18–34 touched) |
| vocabulary | no check | `scripts/v2/check-glossary.sh` + `test/glossary-check.test.ts`; the two real hits it found were fixed (one in `PROGRESS.md`, one in ADR-0003) |
| docs | README listed pages that do not exist yet and cost/disk "placeholders"; api.md lacked the inbox view | README, api.md, ADR-0005/0003 and this file match the code; `docs/v2/smoke-test.md` is new |

**What is still for the human** (besides the M1 summary's revisit list): the
test-only environment knobs, the 10 GiB threshold and its "GB" wording, the
`inbox` view as a protocol addition, and the macOS overlay check that has never
been run on a Mac.


- **20:** Multi-task, Subagents and Tiers (ADR-0008). Choices the ticket left
  open, in rough order of how much they would matter to change:
  - **A Subagent is a child `runWorkflow` inside the parent's transition**
    (one at a time, synchronous). Its id is deterministic from the parent's
    id and the ordinal of the `propose_subagent` handoff (`sa-1`, `sa-1-1`),
    which is what makes a crash mid-child replay exactly (same id, Agent rows,
    Overlay names, Checkpoint keys). Ticket 21 will need to lift the
    synchronous loop to several outstanding children; the record, ids and
    replay contract stay.
  - **Read-only is a Slot property (`overlay: "read-only"`)**, enforced by the
    Container's `:ro` bind mount of a throw-away view, not by `allowedTools`;
    a state can also request `{ kind: "read-only" }` (the multi-task reviewer).
    The bundled `orchestrator` definition stays read-tools-only as shipped in
    ticket 18.
  - **Multi-task states:** `orchestrator_working` (new) and `reviewer_reviewing`
    (shared with the one-shot); control tools `propose_subagent {workflow,
    brief, tier?}`, `submit_result {summary, report, artifacts?}`,
    `accept_result {feedback, verification?}`, `request_result_changes
    {feedback, required}`. The orchestrator finishes with `submit_result`; the
    Session's reviewer is the one that accepts the overall result (final
    approval as in the one-shot). `Session.plan` is `null` for multi-task; a
    planned Subagent's Plan is `Subagent.plan`.
  - **`propose_subagent`'s outcome reaches the orchestrator as the opening
    message of its next turn** (purpose `subagent-result`), not as the
    synchronous tool result: control tools end the Agent's turn by design, so
    this is the engine's message seam. It carries the child's report, verdict,
    integration outcome, conflict paths or failure reason.
  - **The parent's reviewer sees per Subagent: report (summary/report/
    artifacts), verdict, status, integration, conflict paths, error, workflow,
    depth, Tier** — and nothing else of the child (asserted with a sentinel).
    It sees its own direct children, not grandchildren (a grandchild's report
    and verdict go to the child's own reviewer).
  - **Abort vs close/crash:** an Operator abort marks every non-terminal
    Subagent `aborted` (Agents `idle`) and it never resumes; a graceful
    Factory close or a crash leaves them in flight and the next start resumes
    them. (Documented in api.md, workflows.md and here; tested.)
  - **A Conflict inside a Subagent is reported, not fatal**; the conflicting
    Checkpoint (and later ones) is not applied, earlier Checkpoints of the
    same `integrate` call stay applied, the orchestrator is told the paths.
    At the root a Conflict still fails the Session. With one child at a time
    sibling conflicts cannot arise from built-in workflows (the stack only
    changes between children), so the Conflict path is tested with an
    in-process Factory and a custom two-overlay child Workflow (real Podman);
    ticket 21's parallel Subagents will meet it in production.
  - **A failed Subagent does not fail the Session:** its record is `failed`
    with the redacted reason, its own Agents are marked `failed`, the
    orchestrator is told, and it decides what to do. A `completed` child's
    Agents are `done`. **Aborting** the Session (`POST .../abort`) is
    terminal: every non-terminal Subagent record becomes `aborted` (its
    Agents left `idle`) and nothing resumes — `#abortSubagents` in the abort
    branch of `#run`, in `#startRun`'s catch, in `Factory.abort`'s no-live-run
    path and in `#abortStoredSubagents`. **Closing or crashing** the Factory
    is different: it leaves the records in flight and the next start resumes
    the Session and its Subagent exactly. (`Subagent.status: "aborted"` is set
    by that abort handling, not by a Workflow transition: no built-in
    Workflow transitions into its own `aborted` terminal state — relevant to
    tickets 21/22, which must not assume a child can end `aborted` by itself.)
  - **Tier shape: `tiers: [{ name, bindings: { <slotId>: {definition?, model?,
    environment?, skills?} } }]`** (array, not the suggested map; same
    information, simpler schema validation and persistence). Precedence is
    field by field: Tier binding for the child Slot id → Session binding for
    the same Slot id → Session binding of the same Role → child Workflow
    default binding / bundled definition named after the Role → definition
    defaults → Session launch model and Environment. Tier names, keys,
    definitions, models, Environments and skills are validated at launch; a
    Role mismatch against a child Slot is a `Correction:` at
    `propose_subagent` (the child Workflow is not known at launch).
  - **Nested Agent ids are `<subagentId>.<slot>`** (one URL segment, safe
    charset, path separators/`..` refused with `400`): transcript directory,
    Agent row slot, transcript `slot`, Container name suffix, usage `slot` and
    the `/agents/{slot}/…` routes. `Session.agents` still lists only the
    Session's own Slots; nested Agents are `Session.subagents[].agents`. Their
    row ids are deterministic (sha256 prefix) so usage rollups keep one
    identity across replays.
  - **Faux script keys:** `agents["<agentId>"]` first, `agents["<slot>"]`
    fallback (existing scripts unchanged); trace `slot` is the Agent id.
  - **Schema version 15** adds `sessions.tiers`, `sessions.subagents` and
    `agents.subagent_id`; `Session` and `SessionStatus`/`WorkflowName`/
    `TranscriptPurpose` grow as listed in `docs/v2/api.md`.
  - **No Tier UI or CLI flags yet**: the Dashboard launch form lists
    `multi-task` from `/api/workflows` but has no Tier editor; `POST
    /api/sessions` accepts `tiers`. `test/dashboard-planned.test.ts`'s
    workflow-select expectation now includes `multi-task`.

- **21:** Parallel Subagents and fast-forward Integration (ADR-0009). Choices the
  ticket left open, in rough order of how much they would matter to change:
  - **Batch tool shape:** `propose_subagent` keeps the single form
    `{ workflow, brief, tier? }` and adds `{ subagents: [{ workflow, brief,
    tier? }, …] }`; the two forms are mutually exclusive (both → `Correction:`),
    an empty list or more than **8** children is a `Correction:`, and a
    malformed item is too. One parser (`parseSubagentProposals`) serves the
    validator and the transition; per-child checks stay `validateSubagentProposal`.
  - **When the orchestrator gets the result:** when the whole batch is over,
    in one opening message that lists every child of the batch in proposal order
    (`## Subagents sa-1, sa-2 are over …`). A batch of one produces exactly
    ticket 20's `## Subagent sa-1 is over (…)`. The orchestrator does not act
    again until every child of its batch has finished.
  - **Ids:** allocated at proposal time, before any child starts (`sa-1`,
    `sa-2`, … in proposal order; nested `sa-1-1`), so a replay after a crash or
    with a different finishing order derives the same ids, transcript paths,
    Agent rows and Checkpoint keys (tested).
  - **Integration order is proposal order, not finishing order.** A child's
    `host.integrate` inside a batch is queued and applied when the whole batch
    is over, walking the siblings in proposal order. Rationale: acceptance
    order is not reproducible after a crash (two children resume in whatever
    order the event loop gives), proposal order is. Consequence: `integrate`
    inside a batch returns before anything is applied, and `Subagent.integration`
    is written at the end of the batch. Tested with the conflicting child
    finishing first: it is still integrated second and still gets the Conflict.
    (The e2e drives that harder case — the child proposed second and reviewing
    fastest — because the opposite order differs only in timing: the Integration
    order is the proposal order in both.)
  - **Concurrency:** no cap on how many children of a batch run at once beyond
    the 8-per-call bound; tree limits (max concurrent Agents 16, depth 6, total
    spawned, rejection reasons) are ticket 22's, as the text of this ticket and
    the goal list say.
  - **Exclusion predicate, one place:** `#integrationExclude` =
    `isDerivedPath` (Cache paths) OR the `.gitignore` matcher. The store applies
    it to the Conflict check **and** to the Layer it adds: excluded changes are
    dropped by writing a filtered copy of the Checkpoint (`copyLayerPaths`,
    new Layer kind `checkpoint`, labelled `… (integrated without N excluded
    paths)`); a Checkpoint whose every change is excluded adds no Layer and logs
    that it added nothing; a dropped deletion is dropped, so nothing of a
    Checkpoint can remove a file that is not in the Layer. The Checkpoint itself
    is never filtered: Review views of it still show the build output.
  - **`.gitignore` semantics: a pure matcher, no host `git` on Sandbox
    content.** `src/sandbox/gitignore.ts` parses `.gitignore` files read out of
    the Layer trees (no view mounted, no `git` binary) and is pinned against
    real `git check-ignore` output in `test/gitignore.test.ts` (36 paths plus a
    nested-repository fixture). Supported: comments, escapes, trailing-space
    rules, `!` negation, trailing `/` (directories only), leading/middle `/`
    anchoring, `*`, `?`, `[a-z]`/`[!a-z]`, `\`, and `**` in its leading, middle
    and trailing forms; nested `.gitignore` files (deeper wins); several and
    nested repositories — rules come from every `.gitignore` between a path's
    **outermost enclosing repository** and the path's directory, which is what
    `git check-ignore` at that root answers; a `.gitignore` above a repository
    does not apply inside it; a path outside every repository is never ignored;
    `.git` paths never match; a file under an ignored directory is ignored
    however a later rule reads. **Not supported, documented:** `.git/info/exclude`,
    `core.excludesFile`/global excludes, POSIX classes (`[[:alpha:]]`), a pattern
    continued with a trailing `\`, and `core.ignoreCase`. Rules are evaluated
    against the tree the Checkpoint would leave behind (stack + Checkpoint on
    top), so a `.gitignore` the Checkpoint adds, changes or deletes counts; a
    repository a Checkpoint itself creates is not detected (repositories are the
    stack's).
  - **Conflict payload:** a Conflict report written to
    `<home>/sessions/<id>/subagents/<subagentId>/conflict-<checkpointId>.md`
    (0600, Secret values redacted) and read back for every hand-off of the
    outcome, so a replay gives the orchestrator the same text. Both versions per
    path (`The Sandbox as it stands now:` / `The Subagent's version (in its
    Checkpoint):`), non-file states in words, binaries named by size and never
    printed, **capped** at 5 paths in full (the rest named) and 1500 characters
    per side. It is delivered inside the orchestrator's `subagent-result`
    opening, indented; the Subagent record keeps the existing
    `integration: "conflict"` + `conflictPaths` (no new API field, so every
    `session` event stays small).
  - **Integration worker:** the implicit Tier `integration`
    (`{ worker: { definition: "integration-worker" } }`), supplied by the
    multi-task Workflow and resolved in `#childBindings`; a launch's own Tier of
    that name wins; every other child Slot inherits as usual (so its reviewer is
    the bundled `reviewer`). An unknown Tier's refusal now ends with a sentence
    naming `integration` (the earlier `its Tiers are "cheap", "wrongrole".`
    prefix is unchanged, which is why `test/multi-task-tiers.test.ts` still
    matches).
  - **Workflow options:** `WorkflowDefinition.options: Record<name, {type:
    "boolean", default, description}>`, declared in code, reported by
    `GET /api/workflows` (name, type, default, description, and the Slots whose
    overlay the option changes). `LaunchSessionRequest.options` may only name
    declared options with boolean values; anything else is `400 invalid_request`
    **before anything exists** (checked by `resolveWorkflowOptions` before
    `#resolveBindings`, so no Session row, no Sandbox and no Agent is created).
    `Session.options` is the **effective** set (defaults filled in) and is
    persisted in `sessions.options` — store schema version **16** — so a resumed
    Session runs with the options it was launched with.
  - **`orchestratorWrites` semantics:** true → the orchestrator Slot's overlay is
    `persistent` (its own Overlay `overlays/orchestrator`), and because its
    definition (`orchestrator`) lists read tools only, the Factory widens a
    `read-only` Slot that an option turns into a writer to **every** generic
    tool (`allowedToolsFor`; `Session.bindings[].allowedTools` reports it). Its
    Checkpoint is frozen and integrated fast-forward in the reviewer's
    `accept_result` transition — **before** Final approval, **after** the
    reviewer has reviewed, so the reviewer's view is the Sandbox stack and does
    not contain the orchestrator's own files (its opening carries the
    orchestrator's report). A Conflict there throws at the root: the Session
    fails with the paths and nothing of the orchestrator's Overlay is applied
    (it is not handed back for another round — listed under "Deliberately not
    here yet"). Checkpoint key `orchestrator:<data.rounds>`, so a changes round
    freezes a new Checkpoint. With the option off (default) nothing about
    ticket 20's read-only orchestrator changes.
  - **Two tests added after the advisor's review (no production change):** the
    root-scope Conflict of `orchestratorWrites` (a fourth e2e:
    `test/parallel-subagents-e2e.test.ts` → the orchestrator writes
    `shared.txt` in its own Overlay, a Subagent changes and integrates it, the
    reviewer accepts → the Session fails with `Integration Conflict: … shared.txt`,
    the stack holds only the Subagent's version and no flattened Layer, the
    orchestrator's Checkpoint is a Layer outside the stack, and its Overlay is
    discarded) and `orchestratorWrites` across a restart
    (`test/parallel-subagents.test.ts`: the Session's stored option, the
    orchestrator's Overlay reopened over its pre-close upper directory — the
    file written before the stop ends up in the Checkpoint and in the flattened
    Sandbox — exactly one freeze and one Integration). The half-written
    "Tests added (23)" tally in the notes above is fixed to 26 (440 total).
  - **Faux-script gotcha found while building this:** with `orchestratorWrites`
    the bundled `orchestrator` definition's `allowedTools` had no write tools,
    so the first e2e attempt got `Tool write_file not found` and the Overlay
    stayed empty — the tool widening above is what makes the option work at all.
  - **Tests and timings:** 440 tests (414 existing + 26 new: 7 gitignore, 13
    parallel-subagents, 4 parallel-subagents-e2e, 1 dashboard-parallel, 1 store);
    two full runs on this tree are recorded below and in the notes. Existing
    tests adapted additively (schema version pin, `/api/workflows` shape,
    `sessionOf` fixture, fake hosts' `options`/`runSubagents`, the `outcome()`
    helper's `conflictReport`); no assertion weakened.


- **R2:** the Milestone 2 review and hardening. **No behaviour change** to any
  Workflow run, **no ADR** (no architectural decision changed), no assertion
  softened — the only test edits are the fakes' honest new shapes (`savePlan`
  returns a Promise, `reviewRejectionLimit` renamed) and the one fixture below.
  - **Engine API for authors** (`src/workflows/index.ts` is the one entry
    point now): named context types (`FinalApprovalContext`,
    `TerminalLogContext`), `SlotOverlayWhen`, `OpeningPurpose`;
    `WorkflowHost.savePlan` returns `Promise<void>` like every other effect;
    `stringParam`/`stringListParam` moved to `src/workflows/params.ts` (they
    were in `one-shot.ts`); `validateSubagentProposals(host, children)` checks a
    whole `propose_subagent` proposal as one batch; the engine-host callback
    `reviewRejectionLimit` is now `blockForReviewRejectionLimit`; the orphaned
    `WorkflowHost` doc comment moved to `WorkflowHost`; every export of the
    module is documented in `docs/v2/workflows.md`.
  - **Two documented authoring rules are now enforced by
    `validateWorkflowDefinition`**: a `legal` tool listed twice in one state,
    and a legal tool shared by two states of the same Slot (recovery counts a
    state's handoffs by tool in the Slot's whole transcript). Both were prose
    in `workflows.md` only; a definition that broke either would have
    mis-replayed after a restart. Built-ins and every test Workflow obey them.
  - **Dead exports removed** (the scan found them): `SubagentProposalParse`,
    `amendmentOf`, `reviewerAmendmentMessage`, `reviewerPlanMessage`,
    `INTEGRATION_TIER_NAME` (use `INTEGRATION_TIER.name`), `skillProposalOf`.
    The message builders `workflows.md` names and `INTEGRATION_TIER` stay
    exported.
  - **`test/slot-bindings-e2e.test.ts`'s "unusable model" fixture** no longer
    names a real catalog Provider: `anthropic/claude-sonnet` →
    `nowhere/m1`, still `400 provider_not_configured` (message `no Provider
    "nowhere" is configured`). It never made a request before either.
  - **The other small T18 leftovers named in the brief** — `#freeId` in
    `src/agents/definitions.ts` and the definition-validation error order —
    were inspected and left as they are: `#freeId` is a deterministic suffix
    loop and both validation failures are `400 invalid_request` naming the
    field.
  - **The smoke run covers M2** (`scripts/v2/smoke-run.mjs`,
    `docs/v2/smoke-test.md`): a planned one-shot Session (Plan tasks
    `in progress` → `done`, an approved amendment to version 2) and a
    multi-task Session from a temp git repository whose parallel Subagents
    conflict on `shared.txt`, resolved by the bundled integration worker.
    The script checks the Plan nodes, the three Subagent nodes and their
    Integrations, the Conflict report on disk and the flattened `shared.txt`,
    and cleans up in `finally` even on a failure (exit 1). It rewrites the
    same faux script file before each launch.
  - **Guide** (`docs/v2/workflows.md`): an authoring-API table, an author
    checklist, updated snippets and names; its example is compiled and run by
    `test/workflow-author-api.test.ts`, which also compares the guide's block
    with the test's mirror, checks that every export of the authoring module
    is named in the guide and that every `host.<name>` in the guide is a
    `WorkflowHost` member.
  - **What a human may want to decide:** whether `savePlan` should really be
    awaited by Workflow authors (consistency with the other effects) rather
    than staying synchronous; whether the new validator rules are strict
    enough (a state's `opening().purpose` stability and the replay contract
    still cannot be checked statically); whether the guide should also list
    the built-ins' message builders (they stay exported, named in the flow
    tables).
### R2 acceptance demo

The Milestone 2 review in one sitting: what R2 ran, what it changed and what it
saw. (This host: Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, Chromium
161 from Playwright 1.66.1; the host is shared, so load is recorded with every
run; all runs used `TMPDIR=/dev/shm/tmp` because the root filesystem's free
space has been tight.)

```
$ npm run typecheck                      # clean (daemon and Dashboard)
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals      # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals  # clean
$ bash scripts/v2/check-glossary.sh      # 240 files checked, no avoided term found

$ TMPDIR=/dev/shm/tmp npm test           # 475 tests in 89 files
  before the review (3eed90a): 467 pass, 0 fail — 211.4 s at load 2.1–2.8
  after the refactor:          475 pass, 0 fail — 207.3 s at load 1.1–2.9

  earlier in R2, five more full green runs of the 475 tests:
  load 1.0–2.5  204.8 s (exit 0)
  load ~2.4     207.9 s (the wrapper shell was cut off by the harness tool
                timeout just after it started; the test process itself ran
                to the end with "pass 475, fail 0")
  load 2.0–3.1  208.1 s (exit 0)
  on the submitted tree (ff6a1b4, two consecutive full runs):
  run D: 475 pass, 0 fail — 211.6 s at load 1.7–2.6 (exit 0)
  run E: 475 pass, 0 fail — 206.0 s at load 2.4–2.9 (exit 0)

$ cd v1 && npm test                      # 229 pass, 0 fail — 1.9 s

$ node scripts/v2/smoke-run.mjs          # exit 0, 31 s at load 1.8–2.1
  again on the submitted tree: exit 0, 30 s at load 2.0–2.2
  (three Sessions: the M1 one-shot, the planned one-shot with a Plan and an
   approved amendment to version 2, and the multi-task with two parallel
   Subagents, a Conflict on shared.txt and the integration worker — recorded
   in docs/v2/smoke-test.md → "The run recorded for R2")

after the runs: podman ps -a / podman images empty (except the warnings on
stderr), no pat-a-mat-* directory left under /dev/shm/tmp, git status clean
```

**What R2 changed** (all review; no new capability):

| Area | Before | After |
| --- | --- | --- |
| authoring entry point | a Workflow imported types from `types.ts`, helpers from `engine.ts`, `stringParam` from `one-shot.ts` | one module, `src/workflows/index.ts`; `params.ts` holds the argument helpers; the built-ins import from the index |
| effects | `savePlan` was synchronous while every other effect returned a Promise | `savePlan` returns `Promise<void>` and is awaited; `log` is documented as the one synchronous call |
| contract types | inline `{ option, overlay }`, `{ data, host, prompt }`, `{ data, autoApproveFinal }`; opening purposes were any `TranscriptPurpose` | `SlotOverlayWhen`, `FinalApprovalContext<D>`, `TerminalLogContext<D>`, `OpeningPurpose` (no `nudge`/`human`) |
| batch proposal check | the multi-task Workflow looped `validateSubagentProposal(child, { index, batchSize })` by hand | `validateSubagentProposals(host, children)` does the loop; the multi-task `validate` calls it |
| engine host callback | `reviewRejectionLimit` (read like a getter) | `blockForReviewRejectionLimit` (it blocks the Session) |
| authoring checks | duplicate legal tools and shared legal tools per Slot were prose only | `validateWorkflowDefinition` refuses both at start-up |
| dead exports | 6 unused exports (`SubagentProposalParse`, `amendmentOf`, `reviewerAmendmentMessage`, `reviewerPlanMessage`, `INTEGRATION_TIER_NAME`, `skillProposalOf`) | unexported (the first four in the API refactor, the last two after the export scan); the export scan is clean |
| docs | `workflows.md` described the pre-review names; the smoke run covered M1 only | `workflows.md` matches the code symbol by symbol (checked by a test), an author checklist and API table added; the smoke run covers the planned one-shot and the multi-task Conflict |
| tests | 467 | 475 (`test/workflow-author-api.test.ts`: the guide's example compiled and run, the doc drift check, the new validator rules, the batch helper, the param helpers) |

**Flakiness:** no test flaked in any R2 run (the baseline, the post-refactor
run and the final runs were all green first time). The suite's known
sensitivity to host load (Podman being slow, not assertions racing) is
unchanged; nothing was retried, no timeout raised, no assertion relaxed. The
smoke run passed first time on both executions (with `--keep` while building
it, then the recorded run).

**What is still for the human:** the R2 decision bullet above (whether
`savePlan` should be asynchronous, how strict the validator should be, whether
the guide should list the built-ins' message builders) plus the M2 summary's
revisit list below.

- **23:** Parallel tool calls. Choices the ticket left open, and the evidence:
  - **Mechanism: pi-agent-core 1.10.0's own `toolExecution`.** Its `Agent`
    runs the calls of one assistant message in parallel by default
    (`executeToolCallsParallel` in `dist/agent-loop.js`: prepare each call in
    call order, invoke all of them without awaiting any, `Promise.all`, then
    emit the tool results in call order; each execution turns its own throw
    into an error result). `PiAgentRuntime` now asks for `"parallel"` by
    default (`OpenConversationOptions.toolExecution ?? "parallel"`;
    `"sequential"` stays on the seam for tests). No Factory-side tool executor
    was written and no tool sets `executionMode: "sequential"` — the loop is
    pi's, unchanged.
  - **Concurrency is unbounded per turn.** All calls of a turn start together;
    there is no cap in the Factory (a model that asks for eight calls gets
    eight concurrent `podman exec` calls). Provider limits cap model requests,
    not tool calls. Documented in api.md; if the human wants a cap it is a
    small addition around the tool execution, not something the current
    mechanism needs.
  - **Results are delivered after the whole turn settles, in call order.**
    They are paired to their `toolCallId`, recorded in the transcript in call
    order (assistant message, then one `toolResult` per call), and sent to the
    model in the next request of the same Agent run. A failing, throwing or
    unknown call is just one error result beside the others; nothing is
    cancelled. (pi's own ordering; choosing completion order would have made
    transcripts non-deterministic and recovery harder.)
  - **A mixed turn: the Control tool is refused, the non-Control calls still
    run.** A Control tool in a turn that calls more than one tool (or two
    Control tools, or the same one twice) changes nothing and returns the
    existing `Correction: a control tool must be the only tool call in its
    turn, and this turn calls N tools. …`; the generic calls of that turn
    execute normally (in parallel) and their results reach the model beside
    the `Correction:`. The alternative — rejecting the whole turn and also
    refusing the generic calls — would throw away work the model asked for.
    Checked centrally in `bindControlTools`/`invalidReason`
    (`toolCallsInCurrentTurn() > 1`), so every Workflow's Control tools and
    later `wait` get it.
  - **`bash`'s remembered working directory: read once when a call starts;
    the last call in call order (not completion order) that sets `cwd`
    wins.** Calls of a turn start in call order, so this is deterministic.
    The other file tools never consult it (relative paths resolve against
    `/sandbox`), as before.
  - **Container start is single-flight in `ManagedContainer`** (`#starting`),
    not a lock: concurrent execs share one start, a failed start rejects its
    waiters and the next call retries. `PodmanContainer` already was
    single-flight; `hasRipgrep`'s probe got the same treatment.
  - **Four existing fixtures were adapted, additively, because a turn's calls
    now run at the same time** (`test/session-e2e.test.ts` twice,
    `test/secrets-e2e.test.ts`, `test/container-lifecycle.test.ts`): a read,
    `ls` or `grep` of a file another call of the SAME turn writes moved to the
    next turn. No assertion was weakened (the one replaced selector,
    `notesAttempt` in session-e2e, now picks the error `read_file` explicitly
    instead of the last one). Everything else in the suite already had
    single-call turns. New tests/scripts must keep that rule.
  - **No new ADR:** no architecture decision changed — pi's mechanism was
    already named in the spec's Implementation Decisions ("parallel tool
    execution is turned on for pi-agent-core"), and the Control-tool-alone
    rule was already enforced by the binder since ticket 03/18.
  - **Design notes for later tickets:** see the note entry above (24: starting
    Jobs in parallel turns; 25: `wait` bound through `bindControlTools` gets
    the rule for free; 26–29: history keeps call order and pairing; R3: the
    choices above).

### 23 acceptance demo

The acceptance criteria measured on the submitted tree (commit `d4c4a3b`,
`TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman
4.9.3, `/` 60 GiB free):

```
$ npm run typecheck                                      # clean
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals     # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals # clean
$ bash scripts/v2/check-glossary.sh                      # 242 files checked, no avoided term found

$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/parallel-tools-e2e.test.ts
  # 1 pass, 0 fail, 17 s; the e2e's own diagnostics:
  #   parallel bash turn: three 2 s calls, in-container span 2102 ms, daemon turn wall 2444 ms
  #   mixed turn (one bash sleep 1 + writes/reads incl. a failure): 1534 ms

$ TMPDIR=/dev/shm/tmp npm test
  run 1: 482 pass, 0 fail — 208.7 s at load 1.3–1.7   (turn wall 2304 ms, mixed 1248 ms)
  run 2: 482 pass, 0 fail — 206.8 s at load 2.2–2.4   (turn wall 2282 ms, mixed 1192 ms)
  (482 = the 475 existing + 7 new: 5 in test/parallel-tools.test.ts,
   1 in test/parallel-tools-e2e.test.ts, 1 in test/workflow-engine.test.ts;
   an earlier run before the session-e2e fixture fix was 481 pass / 1 fail
   in 208 s — the read-after-write race described in the note)

$ cd v1 && npm test                                      # 229 pass, 0 fail — 1.9 s
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs      # exit 0, three Sessions as before
```

After the runs: `podman ps -a` and `podman images` empty, no `pat-a-mat-*`
directory in `/dev/shm/tmp` or `/tmp`, no FUSE mount, no daemon process, `git
status` clean.

**Acceptance criteria**

| Criterion | Evidence |
| --- | --- |
| End-to-end test: three `bash` calls that each sleep 2 s, in one turn, finish in well under 6 s | `test/parallel-tools-e2e.test.ts`: one faux turn with three `bash` calls, each touching `/scratch/started-<n>`, waiting for all three markers (so it reports `saw all` only if all three are in flight) and sleeping 2 s with `date +%s%3N` timestamps. All three report `saw all`, each sleeps ≥ 2000 ms, the three intervals overlap (`latestStart < earliestEnd`), in-container span 2102 ms and daemon-side turn wall ≈ 2.3 s (asserted `< 4500 ms` in-container and `< 5000 ms` turn wall; sequential would be ≥ 6 s and `saw missing`). |
| Test: a Control tool mixed with other calls is rejected with a correction | `test/workflow-engine.test.ts` (two different Control tools and the same one twice in a turn → `Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools.`, `handoff` stays null; lone one accepted); `test/parallel-tools-e2e.test.ts` (worker `submit_result` + `bash` → `Correction:` + the bash result, nothing submitted; reviewer `accept_result` + `request_result_changes` → both `Correction:`; reviewer `read_file` + `accept_result` → read ran + `Correction:`; lone `accept_result` accepted; the Session completes only through the lone calls). |
| `npm test` (v2) and the v1 suite pass; at least one commit starting `T23: ` on branch `v2`; working tree clean | Two green full runs above; v1 229; commits `5832b88` and `d4c4a3b` (plus the docs commit that records these numbers) all start `T23: ` on `v2`; tree clean. |


### 24 acceptance demo

The acceptance criteria measured on the submitted tree (branch `v2`, `TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/` 60 GiB free, load 1.4–1.9):

```
$ npm run typecheck                                       # clean
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals      # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals  # clean
$ bash scripts/v2/check-glossary.sh                       # 248 files checked, no avoided term found

$ TMPDIR=/dev/shm/tmp node --test test/jobs-unit.test.ts
  # 7 pass, 0 fail, 0.6 s

$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/jobs-e2e.test.ts
  # 8 pass, 0 fail, ~50 s (starter, kill, idle grace x2, crash-notice, crash-running, interrupted, redaction)

$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/dashboard-jobs.test.ts
  # 2 pass, 0 fail, ~16 s (Chromium: the Jobs panel live over the WebSocket, then after a reload)

$ TMPDIR=/dev/shm/tmp npm test
  run 1: 499 pass, 0 fail — 235.2 s at load 1.7–1.9   (commit 44edfec's tree)
  run 2: 499 pass, 0 fail — 231.2 s at load 1.3–1.7   (commit 6154e59's tree)
  run 3: 499 pass, 0 fail — 234.6 s at load 2.2–2.6   (commit d1d6901's tree)
  run 4: 499 pass, 0 fail — 234.7 s at load 1.5–1.9   (commit 92faf8d's tree: HEAD's code;
                                                       only four `export` keywords and this
                                                       documentation changed after run 3)
  (ticket 23's 482 tests took 208.7 s at load 1.3–1.7, so ~26 s added at concurrency 2.
   One earlier run of the same tree had one failure, in this ticket's own new e2e test: a
   "no Container anywhere" assertion that other files' parallel tests broke; it was
   replaced by the per-Session check and is green in every later run. No existing test
   flaked in any run.)

$ cd v1 && npm test                                       # 229 pass, 0 fail
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs       # exit 0
```

After every run: `podman ps -a` and `podman images` empty, no `pat-a-mat-*` directory left in `/dev/shm/tmp`, no FUSE mount, no daemon process, `git status` clean.

**Acceptance criteria**

| Criterion | Evidence |
| --- | --- |
| End-to-end test: start a Job, do other tool calls, and the completion message arrives with the exit code | `test/jobs-e2e.test.ts` test 1 (real daemon + rootless Podman + faux): the worker starts `bash {background: true}` (`sh -c 'echo one; sleep 1.5; echo two; exit 7'`); the tool result is recorded > 1 s before the Job's own `finishedAt` (it returned at once); the next turn is a 2.5 s foreground `bash`, during which the Job ends; the turn after that is text only, so the Factory reaches the boundary and injects the completion message — `purpose: "job-completed"`, `jobId: "job-1"`, text `Background job job-1 finished: status failed, exit code 7.` — exactly once, after the previous turn's tool results (`otherResult.seq < notice.seq`) and immediately before the assistant message that answers it (its tool calls are the `job_status`/`job_output` calls). The faux trace proves the ordering from the model's side: no earlier request carries the message, the first that does has it as the last message, once. |
| `job_output` shows a tail of the output | same test: `job_output {job_id, tail: 1}` → `--- job-1 (failed (exit code 7)) last 1 line of /scratch/jobs/job-1.log (8 bytes) ---\ntwo`; the default tail shows both lines; `{from: 1, to: 1}` → `1\tone` (numbered). `test/jobs-unit.test.ts` adds the caps: 400 000-line log, tail reads the end (≤ 500 lines), a range is served from the first 1 MiB, a partial first line is dropped, CRLF, empty log, missing file. |
| `job_kill` works | `test/jobs-e2e.test.ts` test 2: a `sleep 120` Job is killed; the result is `killed job-1 (exit code 143)`, the Job's status is `killed` with exit code 143 or 137, the Job ran < 30 s (no 2-minute wait), a `/proc` scan inside the Container right after finds no `sleep 120`, the exit file holds 143/137, no completion message is sent, and the Session still completes. |
| Test: the idle grace period does not stop a Container with a live Job | `test/jobs-e2e.test.ts` tests 3 and 4 (grace 0.5 s, asserted past it): (3) a Job started in a human turn at `awaiting_final_approval` — 1.5 s past the grace the Container is still `running` and the daemon logged no stop; once the Job ends the grace runs out and the Container is stopped; a second human message then delivers the pending completion message before the Operator's message, once. (4) a **paused** Session — its parked Agent's Container survives 3 s past the grace with its Job running, and stops once the Job ends. Test 6 adds the recovery case: the restarted daemon does not stop a kept Container with a live Job. |
| `npm test` (v2) and the v1 suite pass; at least one commit starting `T24: ` on branch `v2`; working tree clean | Four green full runs above (499/499 each); v1 229/229; commits `20fe23d`, `44edfec`, `6154e59`, `d1d6901`, `92faf8d` (code) and the docs commits after them all start `T24: ` on `v2`; tree clean, no Container, image, FUSE mount, temp directory or daemon left behind. |


### 26 acceptance demo

The acceptance criteria measured on the submitted tree (branch `v2`, `TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB; the host was shared and its load average swung between 1.7 and **74** while this ticket ran):

```
$ npm run typecheck                                       # clean
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals      # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals  # clean
$ bash scripts/v2/check-glossary.sh                       # 268 files checked, no avoided term found
$ cd v1 && npm test                                       # 229 pass, 0 fail (~2 s)
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs       # exit 0, the three Sessions of R2 unchanged

$ TMPDIR=/dev/shm/tmp node --test test/compaction-truncation.test.ts   # 17 pass, 0.1 s
$ TMPDIR=/dev/shm/tmp node --test test/compaction-provider.test.ts     # 7 pass, 0.1 s
$ TMPDIR=/dev/shm/tmp node --test test/events-hub.test.ts              # 12 pass, 0.05 s (one new)
$ TMPDIR=/dev/shm/tmp node --test test/compaction-factory.test.ts      # 5 pass, 1-35 s depending on load (in-process, no Container)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/compaction-e2e.test.ts
  # 2 pass, 8-11 s (real daemon, one rootless Podman Container, the faux Provider)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/dashboard-compaction.test.ts
  # 1 pass, ~10 s (Chromium, one Container)

$ TMPDIR=/dev/shm/tmp npm test                            # 558 tests, --test-concurrency=2
  run 1:  554 pass,  4 fail —  738.8 s at load 16-48   (jobs-e2e grace, multi-task-e2e read-only, parallel-subagents-e2e, provider-limits)
  run 2:  556 pass,  2 fail —  679.5 s at load 11-19   (jobs-e2e grace, parallel-tools-e2e)
  run 3:  557 pass,  1 fail —  244.2 s at load 3.2     (multi-task-e2e read-only)
  run 4: **558 pass,  0 fail —  331.3 s at load 4-14** (green; tree of c48c3a4, before the docs-only commits)
  run 5:  556 pass,  2 fail —  810.8 s at load 4-17    (jobs-e2e grace, parallel-tools-e2e)
  run 6:  554 pass,  4 fail — 1112.6 s at load 10-25   (jobs-e2e grace, parallel-subagents-e2e, recovery, import roots; two hit the 120 s wait)
  run 7:  555 pass,  3 fail —  297.2 s at load 5-12    (three Environment tests: a stale `localhost/pat-a-mat/env:*` image from a killed
                                                        single-file run made a fresh build report "reused" — see below)
  run 8:  555 pass,  3 fail —  574.5 s at load 2-25    (parallel-tools-e2e, session-e2e, environments-session)
  run 9:  hung in jobs-e2e (three of its tests failed and left daemons alive) — killed by hand
  run 10: killed at load 12-20 after 75-80 s timeouts in two browser tests
  run 11: **558 pass, 0 fail —  260.6 s at load 1.8-3.4** (green, on the submitted tree `1b5c567`)
  (the 558 tests are the 525 of ticket 25 plus 33: the 17 + 7 + 5 + 2 + 1 new tests of the five new files, plus the routing
   test in test/events-hub.test.ts)
```

Ticket 26's own five new files, re-run on the submitted tree in a quiet window:
`node --test` of the 63 tests in the two compaction unit files + `compaction-factory` + `events-hub` + `jobs-unit`
+ `usage-cost` + `workflows-generic` + `glossary-check` = **63 pass in 1.9 s**, and
`test/compaction-e2e.test.ts` + `test/dashboard-compaction.test.ts` = **3 pass in 12.1 s** (with the global setup).

**The failures are all in tests this ticket did not touch, and they are host-load flakes.** Evidence:

- Every one of them passes when its file is run alone at load ~4 (`test/jobs-e2e.test.ts`,
  `test/multi-task-e2e.test.ts` ×2, `test/parallel-subagents-e2e.test.ts`, `test/provider-limits.test.ts`
  were re-run alone and green); the failing assertion moves between runs, and the same files were
  green in runs 3 and 4.
- The most frequent one, `test/jobs-e2e.test.ts`'s "the idle grace period does not stop a Container
  with a live Job", asserts `daemon.output().includes("was stopped after") === false` over the whole
  daemon log. The daemon legitimately logs `the worker Container was stopped after 1 s of idleness`
  for the *earlier* idle period (the test's idle grace is 0.5 s and the gap between
  `awaiting_final_approval` and the Operator's human message is longer than that under load), and the
  line stays in the log. A focused repro of that sequence fails **4/4 rounds on this tree and 3/3 on
  the tree of ticket 25** (`3e1a531`, a worktree, no compaction code), so the mechanism predates this
  ticket. It is listed under "Flakes to fix in R3" below rather than papered over here.
- The Environment failures in run 7 were **stale images**: an interrupted single-file run (my own, killed at
  23:06) left `localhost/pat-a-mat/env:*` images behind, they went into the next runs' name-based baseline
  (ticket 14's warning), and a fresh `mini` Environment then reported `reused` instead of `built`. Removing
  every image (`podman rmi -f`) before a run fixed it: the run from an empty store (run 8) has no such
  failure, and a full run leaves the store empty again.
- Nothing in the ticket touches Container, Job or idle-grace code: the only runtime-path change is a
  pure function call inside `streamFn` before the model request.

### 25 acceptance demo

The acceptance criteria measured on the submitted tree (branch `v2`, `TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB, load 1.9–2.9):

```
$ npm run typecheck                                       # clean
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals      # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals  # clean
$ bash scripts/v2/check-glossary.sh                       # 255 files checked, no avoided term found

$ TMPDIR=/dev/shm/tmp node --test test/wait-factory.test.ts                     # 15 pass, 0 fail, ~2 s
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/wait-e2e.test.ts
  # 6 pass, 0 fail, ~17 s (timer 1.2 s, job 4.1 s, human 0.9 s, child_finished 2.4 s, slot 1.0 s, SIGKILL 6.2 s)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/wait-container-e2e.test.ts
  # 3 pass, 0 fail, ~15 s (Container stop/restart 4.9 s, live Job keeps it 5.3 s, job wake across a SIGKILL 4.3 s)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/dashboard-waiting.test.ts
  # 1 pass, 0 fail, ~1 s (Chromium)

$ TMPDIR=/dev/shm/tmp npm test
  run 1: 523 pass, 0 fail — 251.0 s at load 1.2   (commit e25f493's tree; before the recovery-test wait below)
  run 2: 522 pass, 1 fail — 251.9 s at load 2.7   (commit e25f493; the failure was the pre-existing
                                                   `recovery.test.ts` fixed-time settle recorded under
                                                   tickets 12/13/19 — it waited 2.5 s for a turn that
                                                   holds a 2 s `bash` beside a write; see below)
  run 3: 523 pass, 0 fail — 252.2 s at load 1.9   (commit 15a7133's tree)
  run 4: 523 pass, 0 fail — 249.2 s at load 2.9   (commit 15a7133's tree)
  run 5: 523 pass, 0 fail — 259.0 s at load 1.8   (commit 2235595's tree)
  run 6: 523 pass, 0 fail — 248.6 s at load 2.9   (commit 2235595's tree)
  run 7: 525 pass, 0 fail — 257.7 s at load 1.6   (commit a114069's tree: HEAD's code)
  run 8: 525 pass, 0 fail — 253.0 s at load 3.2   (commit a114069's tree: HEAD's code; only this
                                                   documentation changed after run 7)
  (ticket 24's 499 tests took 231–235 s at load 1.3–2.6, so ~+20 s added at concurrency 2:
   the new files' own wall time is ~35 s, and they run beside other files. No existing
   assertion changed.)

$ cd v1 && npm test                                       # 229 pass, 0 fail
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs       # exit 0 (the three Sessions, the Conflict, the Plan)
```

**The one test change to an existing file** (commit `15a7133`, `test/recovery.test.ts`): its
"a paused Session stays paused across a crash" test waited a fixed `settle(2_500)` for the
worker's first turn — a turn that holds a `write_file` beside a `bash sleep 2` — to settle
before crashing the daemon. On a loaded host the turn takes longer than 2.5 s and the write
is reported as interrupted, which is exactly what run 2 hit. It now waits for the thing it
expects (the `write_file` result in the worker's transcript, up to 60 s) and keeps a 1 s
settle afterwards for the "no new model request while paused" assertion. No assertion was
removed or loosened; the test is deterministic now (3/3 in isolation and green in runs 3–4).

After every run: `podman ps -a` and `podman images` empty, no `pat-a-mat-*` directory in
`/dev/shm/tmp`, no FUSE mount, no daemon process, `git status` clean. (One `localhost/pat-a-mat/env:*`
and `debian:stable-slim` pair left by an interrupted earlier single-file run was removed with
`podman rmi -f`; a full run from an empty image store leaves the store empty, verified.)

**Acceptance criteria**

| Criterion | Evidence |
| --- | --- |
| End-to-end tests for each wake source | `test/wait-e2e.test.ts`, a real daemon with rootless Podman Containers and faux turns — one test per source. **Job completed**: the worker starts `sh -c 'echo one; sleep 2; echo two; exit 3'` with `bash {background: true}`, calls `wait { for: ["job_completed"], timeout: 30000 }` (the Agent shows as `waiting` while the Job runs), and is woken with **one** message: the Job's completion message (`purpose: "job-completed"`, `jobId: "job-1"`, `waitWakeId` set, `Background job job-1 finished: status failed, exit code 3.`), no second notice and no `wait-wake`; the model answers it with `job_output` and reads `one`/`two`. **Human message**: `wait { for: ["human_message"] }` → the Operator posts `POST …/agents/worker/messages`; while waiting the faux trace shows no new request (checked twice, 500 ms apart) and the wake is the Operator's message itself (`purpose: "human"`, `source: "operator"`, `humanMessageId`), exactly once, no `wait-wake`. **Timer**: `wait { for: ["timer"], timeout: 700 }` → the tool result is recorded at once and the turn ends with it; the wake message `Your wait is over: 700 ms passed, the timeout you set. …` (`wait-wake`), and the next model request comes ≥ 650 ms after the wait's result while the total is 2 requests. **Child finished**: a multi-task Session whose orchestrator calls `propose_subagent { workflow: "one-shot", brief: "write notes.txt", wait: false }`, then `wait { for: ["child_finished"], timeout: 120000 }`; the child (real Container, `write_file notes.txt`, its own reviewer) completes, and the orchestrator is woken with `## Subagent sa-1 finished (completed)` carrying the child's report, its reviewer's verdict and `Integration: applied`; the orchestrator then reads `notes.txt` (`written by the child`) **after** the wake — the Checkpoint was integrated while it waited and its read-only view was refreshed — and the reviewer's opening lists `sa-1 (one-shot, depth 1): completed` because `data.outcomes` is refreshed from `host.subagentOutcomes()`. The SIGKILL test adds durability: a 5 s timer wait whose daemon is killed and restarted after the deadline wakes at once (elapsed ≥ 5000 ms and < 8500 ms), with one wake. `test/wait-container-e2e.test.ts` test 3 adds a **job_completed** wake across a SIGKILL: the Job runs on in its kept Container while the daemon is dead, and the restarted daemon wakes the waiting Agent with the Job's completion message once (`purpose: "job-completed"`, `jobId: "job-1"`, `exit code 0`), `completionDelivered: true`, no nudge and three assistant turns. `test/wait-factory.test.ts` adds the human wake across an in-process close/recovery (delivered once) and `close()` returning at once with a ten-minute wait pending, the wait row kept for the resume. |
| Test: no Provider slot is held while waiting | `test/wait-e2e.test.ts` "no Provider slot is held": the faux Provider is capped at `concurrency: 1` (`PUT /api/providers/faux/limits`), Session A waits for a human message, then Session B runs three model requests (three turns with a `bash` call each) and completes while A is still `waiting`; the faux trace shows `maxInFlight(spans) === 1` throughout and exactly 4 worker requests (A's one wait call + B's three); A's answering request is the fifth after its wake. `test/wait-factory.test.ts` adds the unit side: `ProviderLimiter.inFlight()` is `{provider: 0, models: {…0}}` while the Agent waits, and a paused/waiting Agent makes no request at all. |
| Test: the Container stops while waiting with no Jobs, and restarts on wake | `test/wait-container-e2e.test.ts` test 1 (idle grace 1.5 s): the worker writes `notes.txt`, calls `wait { for: ["human_message"] }`; its Container is captured with `containerId`/`containerMountsOf` while up, then `AgentSummary.container` goes `stopped` and `containersWithLabel('pat-a-mat.session=<id>')` is empty while the Agent is still `waiting`; the Operator's message wakes it, a Container with the same name starts again, `containerMountsOf` is **deep-equal** to the list captured before, and the worker's `bash cat notes.txt` afterwards returns `kept while waiting`. Test 2 is the other direction: the same grace, a `sleep 4` Job started in the background, then `wait { for: ["job_completed"] }` — 1.5 s later (more than two grace periods) `AgentSummary.container` is still `running` and `containerId` is the same Container, and the Job's completion message then wakes the Agent and completes the Session. |
| `npm test` (v2) and the v1 suite pass; at least one commit starting `T25: ` on branch `v2`; working tree clean | Six consecutive green full runs on the code of the last four commits (runs 3–8 above; the two on HEAD's code are 525/525); v1 229/229; commits `e25f493`, `15a7133`, `2235595`, `a114069` (and the docs commits after them) all start `T25: ` on `v2`; tree clean, no Container, image, FUSE mount, temp directory or daemon left behind. |

### 27 acceptance demo

The acceptance criteria measured on the submitted tree (branch `v2`, `TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB; the host's load swung between 1.0 and 12 while this ticket ran):

```
$ npm run typecheck                                          # clean
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals         # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals     # clean
$ bash scripts/v2/check-glossary.sh                          # 272 files checked, no avoided term found
$ cd v1 && npm test                                          # 229 pass, ~1.9 s
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs          # exit 0 (three Sessions; unchanged)

$ TMPDIR=/dev/shm/tmp node --test test/compaction-threshold-summary.test.ts \
    test/compaction-threshold-summary-factory.test.ts test/compaction-provider.test.ts
  # 34 pass, 0.5 s (19 seam-3 + 6 in-process Factory + 9 provider incl. 2 new)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts \
    test/compaction-e2e.test.ts test/dashboard-threshold-summary.test.ts test/dashboard-compaction.test.ts
  # 5 pass, 13.7 s at load ~2.3 (real daemon; Podman for compaction-e2e and dashboard-compaction only)

$ TMPDIR=/dev/shm/tmp npm test                               # 587 tests, --test-concurrency=2
  run 1 (before the usage-cost SCHEMA_VERSION pin): 581 pass, 6 fail — 887 s at load 9–12
    (usage-cost 20 vs 21 — fixed; jobs-e2e grace, parallel-tools span, provider-limits slot,
     session-e2e and skills-e2e timeouts — all pre-existing host-load flakes)
  run 2: 584 pass, 3 fail — 590 s at load 4–5   (jobs-e2e grace, parallel-tools span, skills-e2e crash)
  run 3: 584 pass, 3 fail — 594 s at load 2.6–4.5 (jobs-e2e grace, multi-task-e2e read-only, parallel-tools span)
  run 4: **587 pass, 0 fail — 265.1 s at load 1.6–3.3** (green, tree 2d3e793)
  run 5: **587 pass, 0 fail — 258.5 s at load 2.6–3.3** (green, same tree, immediately after run 4)
  run 6 (after the test-harness tidy `9216ce4`, which drops an unused option from a helper signature): 585 pass, 2 fail — 667.4 s at load 3.4–4.5 (the same two known flakes: jobs-e2e grace, parallel-tools span; the two edited test files pass 25/25 alone)
  (587 = 558 of ticket 26 + 29: 19 + 6 + 2 new files' tests + 2 in test/compaction-provider.test.ts)
```

**The failures in runs 1–3 are pre-existing, load-sensitive flakes in tests this ticket did not touch.** Every one of them passes when its file is run alone (jobs-e2e 8/8 in 56 s, multi-task-e2e 5/5 in 91 s, skills-e2e 5/5 in 61 s, provider-limits 10/10 in 62 s, session-e2e 4/4 in 58 s) and the failing test moves between runs. Direct evidence they predate this ticket: a worktree of the base commit `5fa40fd` (ticket 26's last commit, no ticket 27 code) at load 3.2 ran `test/jobs-e2e.test.ts` and `test/parallel-tools-e2e.test.ts` and failed the same two tests the same way — `no Container was stopped` (the whole-log grace assertion) and `the three 2 s calls finished in one turn in 6206 ms` (7/9 passing). Both are already listed under "Flakes to fix in R3" (ticket 26's list); this ticket did not change an assertion in any of those files.

One interrupted isolated run (the jobs-e2e grace test's file loop, killed by the harness's 20-minute command timeout while a `jobs-recover-running` Container was starting) left a container in `Stopping`, four images and temp dirs; I killed its `sleep infinity`, removed the container (`podman rm -f`), the images (`podman rmi -f`) and the `/dev/shm/tmp/pat-a-mat-*` temp files before run 4, and run 4 and run 5 left `podman ps -a` and `podman images` empty (a run from an empty image store leaves it empty), no temp dirs, no FUSE mount and no daemon process.

**Acceptance criteria**

| Criterion | Evidence |
| --- | --- |
| Seam-3 tests with a faux compaction model: the result fits the budget, the pairing invariants hold, and X and N are respected | `test/compaction-threshold-summary.test.ts` (19, no daemon, no Podman, `test/helpers/compaction.ts` + `FauxCompactionModel`): **X** — the fixture is tuned to the exact `estimateMessagesTokens` of the one counting rule: at 1 199 of a 2 000-token window (X = 60%, threshold 1 200) the strategy returns the input unchanged with **0** model calls and a note saying so; at 1 200 it is called **once** and summarises; the 80% default boundary (799 vs 800 of 1 000 tokens) is checked the same way; a context over `promptBudget` (7 600 of 10 000, budget 7 500) but under X = 80% comes back unchanged with 0 calls, and the same fixture at X = 75% summarises. **N** — the same eight-interaction history at N = 20 and N = 60 hands the model the exact oldest whole interaction units the documented basis names (two different segments, `model.requests[0].messages`), keeps the newest part unchanged, keeps the bootstrap (a sentinel string is absent from the model's input and present unchanged in the output), and the note says `the oldest N% of the history (M messages)`; N = 1 summarises one interaction and N = 99 keeps the newest interaction. **The budget** — a fixture whose naive summary result is measured at > 750 tokens against a 750-token budget is fitted by the truncation fallback with **one** model call per run (notes say `still over the budget`); the impossible case (system prompt alone over the budget) stays over with `expectFits: false`, bootstrap kept, one note, notes saying `still over the budget`. **Pairing** — `pairingProblems` empty and no orphaned call or result for N in 1 … 99 across a two-call turn, a three-call turn and result groups, and on a previously trimmed history (`[context compaction removed …]` note + omitted tool outputs); the summary note is a `user` message with one text block, no `toolCallId`, its timestamp the first summarised message's; `expectCompaction` deep-freezes the messages and options, checks no mutation, bootstrap first and unchanged, pairing, the budget fit and determinism (two runs equal). Also: a throwing model rejects; a missing model rejects only when it would summarise; invalid options in a direct call reject; the registry's option specs and `resolveCompactionOptions` defaults/bounds/unknown names. `test/compaction-threshold-summary-factory.test.ts` (6, in-process Factory on the **production** registry, real SQLite): X and N options persisted as the effective record (`{thresholdPercent: 80, oldestPercent: 50}` defaults; `{80, 40}` given) and surviving a reopened store and a new Factory; a Session crossing the threshold compacts with `threshold-summary` (record: `tokensBefore 7279 > budget 7000`, `tokensAfter 5228 ≤ 7000`, `costMicros 500`, `usageKey aux:compaction:<id>:worker:1`, exact notes), the next request's faux trace carries the note and not the summarised turn, the transcript keeps the whole 8 000-character turn, the usage row `aux:compaction:<id>:worker:1:1` (400/50, 500 micro-USD) rolls into the Session totals, and the compaction call's tokens cross a 400-token budget; over budget but below X = 99% → one row, `tokensBefore === tokensAfter`, `overBudget: true`, `costMicros`/`usageKey` null, no usage row, no compaction-model request; a compaction-model error turn leaves the request uncompacted and the Session completes with no row and no usage; a child Workflow's critic Slot inherits the Session's `reviewer` compaction binding with its options and compacts with them (`sa-1.critic`, `oldestPercent 25` note, its own usage row). `test/dashboard-threshold-summary.test.ts` (2, Chromium): the launch form renders `launch-slot-worker-compaction-option-thresholdPercent` / `-oldestPercent` from the specs (placeholders `80 (default, 1–99)` / `50 (default, 1–99)`), sends 70 and 25, the Session carries `{strategy: "threshold-summary", model: "faux/m1", options: {thresholdPercent: 70, oldestPercent: 25}}`, the agent page's Compaction row shows the strategy, model, tokens and `$0.0005 (500 micro-USD)`, the Session page's Slots section shows `oldestPercent 25, thresholdPercent 70`; empty options resolve to 80/50 and a value of 250 fails the input's `checkValidity()`. |
| `npm test` (v2) and the v1 suite pass; at least one commit starting `T27: ` on branch `v2`; working tree clean | Two consecutive green full runs on the code of `2d3e793`: 587/587 in 265.1 s and 258.5 s (above); the commits after them change only docs and a test-helper signature (`9216ce4`; its two test files pass 25/25 alone and run 6 failed only the two known flakes). `cd v1 && npm test` 229/229; commits `374a14e`, `2d3e793`, `5ad50c5`, `9216ce4` and the demo commit — all start `T27: ` on `v2`; tree clean, no Container, image, FUSE mount, temp directory or daemon left behind. |

Suite time delta: ticket 26's 558 tests took 331.3 s and 260.6 s at load 1.8–3.4; ticket 27's 587 take 265.1 s and 258.5 s at load 1.6–3.3 — the 29 new tests add ~0.5 s of unit time and ~4–5 s of e2e time (they overlap under `--test-concurrency=2`), so no measurable wall-time increase at comparable load.

### 28 acceptance demo

The acceptance criteria measured on the submitted tree (branch `v2`, `TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB). The shared host was **busy** for most of this ticket: its I/O stall (PSI) swung 0–86 %, load 2–21, and Podman e2e tests ran 2–3× slower in the busy stretches; the ticket's own tests are pure or in-process and stayed fast throughout.

```
$ npm run typecheck                                          # clean (both projects)
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals         # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals     # clean
$ bash scripts/v2/check-glossary.sh                          # 277 files checked, no avoided term found
$ cd v1 && npm test                                          # 229 pass, rc=0
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs          # exit 0, 100 s (3 Sessions, unchanged)

$ node --test test/compaction-triage-walk.test.ts            # 31 pass, 0.07 s (seam 3, no daemon, no Podman)
$ node --test test/compaction-triage-walk-factory.test.ts    # 5 pass, 1.1 s (in-process Factory, real SQLite)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/dashboard-triage-walk.test.ts
                                                             # 2 pass, 12.5 s (Chromium; 28 s of that the setup)
$ node --test test/compaction-{triage-walk,triage-walk-factory,threshold-summary,
    threshold-summary-factory,truncation,provider,factory}.test.ts
                                                             # 93 pass (the pure seam-3 + provider + factory files)

$ TMPDIR=/dev/shm/tmp npm test                               # 626 tests, --test-concurrency=2 (587 + 39)
  run 1 (uncommitted tree, load 2.7–3.6, io calm):  624 pass, 2 fail — 566 s
        (jobs-e2e grace; parallel-subagents-e2e "both children's Containers exist" — known)
  run 2 (same, load 2.6–3.3):                       623 pass, 3 fail — 550 s
        (jobs-e2e grace; parallel-tools-e2e span; wait-container-e2e "no such object")
  run 3 (commit 964e5c7, load 2.1–4.3):             623 pass, 3 fail — 709 s
        (dashboard-sources e2e 90 s wait; jobs-e2e grace; parallel-tools-e2e span)
  run 4 (commit 964e5c7, load 2.0–4.5):             625 pass, 1 fail — 622 s
        (jobs-e2e grace only)
  run 5 (commit 964e5c7, load 3.8–5.4):             624 pass, 2 fail — 760 s
        (jobs-e2e grace; container-lifecycle "the worker's grace is the 10-minute default")
  run 6 (commit 964e5c7, load 2.6→12.7, big burst): 623 pass, 3 fail — 919 s
        (jobs-e2e grace; parallel-tools-e2e span; provider-limits 90 s queued wait)
  run 7 (commit 964e5c7, load 2.6→3.5, quiet start): 625 pass, 1 fail — **260 s**
        (multi-task-e2e "the orchestrator is read-only": the documented `could not write hack.txt: exit code 1`
         instead of `/Read-only file system/` flake; same failure as the ticket 26 list)
  run 8 (commit 964e5c7, load 3.3–4.2):             **626 pass, 0 fail — 316 s** (green)
  run 9 (commit 964e5c7, load 3.3→11.5, burst):     621 pass, 5 fail — 974 s
        (dashboard-providers queued 130 s; recovery 62 s; jobs-e2e grace; multi-task-conflict 36 s;
         parallel-tools-e2e span — all in the ticket 26/27 flake list, none in compaction code)
  run 10 (commit ac06014, the submitted docs commit, load 2.6→5.1):
                                                     **626 pass, 0 fail — 268 s** (green)
```

**Every failing test in runs 1–9 is a pre-existing load-sensitive test outside ticket 28's code** (the list under "Flakes to fix in R3" above; `git diff --stat 30f9e4c..HEAD -- src web bin` touches only `src/compaction/{index,registry,threshold-summary,triage-walk,units}.ts`). On this host the group (`jobs-e2e` grace, `parallel-tools-e2e` spans, `recovery`, `idle-monitor`/`container-lifecycle` timing reads, `provider-limits` 30 s windows, `dashboard-sources`/`dashboard-providers` 90 s browser waits) fails whenever I/O stalls and passes on the quiet stretches — the green run 8 and the 260 s run 7 are the two quiet-window runs, and the new tests passed in **every** run. The `jobs-e2e` grace test (the whole-log assertion) failed in 7 of 9 runs here, including alone (run at 79 s wall where ticket 25 measured jobs-e2e ~50 s); it is the first item in R3's fix list.

Suite time delta: on a quiet host the 626 tests take **260–316 s** against ticket 27's 587 in **258.5–265.1 s** — the 39 new tests add ~13 s of file time (12.5 s of it one Chromium file) that overlaps under `--test-concurrency=2`, so wall time is unchanged (measured 260 s in run 7, 316 s in run 8 at load 3.3–4.2). Under the host's I/O bursts the same suite took 550–974 s with only load flakes failing.

**Acceptance criteria**

| Criterion | Evidence |
| --- | --- |
| Seam-3 tests: the decisions are applied correctly, windows cover the whole history exactly once, malformed model output is handled, and the fallback works | `test/compaction-triage-walk.test.ts` (31 tests, 0.07 s, no daemon/Podman, `test/helpers/compaction.ts` + `FauxCompactionModel`). **Decisions** — `keep` unchanged (exact deepEqual, one call); `keep-output` on a two-call turn with text and a thinking block yields exactly `[toolCall k1 bash {}, toolCall k2 read_file {}]` plus both `toolResult`s unchanged, prose/thinking/arguments absent, `pairingProblems` empty; `keep-output` with no tool result (a plain assistant turn, a user message) is `keep`; `summarize` yields exactly one `user` message `[triage note: interaction i0, 2 messages]\n<replacement>`, one text block, no `toolCallId`, timestamp = the replaced interaction's first message, `isTriageNote` only for it; `drop` removes exactly the interaction; a mixed 5-interaction history (keep-output, keep, summarize, drop, keep) asserts the exact resulting list, the bootstrap first and unchanged, order kept, `pairingProblems` empty, input unmutated, deterministic. **Windows** — coverage derived only from the interaction ids in the recorded questions (`It covers interactions: …` cross-checked against the `in this order:` line): 7 interactions with `windowSize` 3 → `[i0..i2] [i3..i5] [i6]`; 45 interactions at the default 20 → `[i0..i19] [i20..i39] [i40..i44]` (and `windowSize` 9 → five windows of nine); boundaries: 5 interactions < one window → one window of all five, exactly `windowSize` → one window, 1 interaction → one window, bootstrap-only → **0 calls** and unchanged with the "only the bootstrap" note. **Malformed output** — non-JSON (`I think you should keep everything.`), empty and whitespace, wrong schema (`[…]`, no `decisions`, `decisions` a string/object, `"drop everything"`, `42`), unknown decision (`discard` on i1 → i1 kept, i0 keep and i2 drop applied), missing id (`{decision:"drop"}` → its interaction kept, the others applied), duplicate id (i0 twice → i0 kept, third mention not recounted), `summarize` with no/blank/non-string text (kept, counted), extra fields and ids outside the window (tolerated, 0 malformed), bare history index `0`/`"0"` as an id (drops i0), prose-wrapped and fenced JSON (applied, 0 malformed), one bad window of three (its 2 interactions kept, the other windows apply), and a model that throws (rejects for the framework's uncompacted path); each asserts the exact resulting messages and the notes' `malformed: K interaction(s) kept by default for malformed model output` count, and none loses an un-decided message. **Fallback** — 6 interactions over a 1 500-token budget, all `keep` → exactly **1** model call (the window), result ≤ 1 500, notes `but still over the budget (… > 1500): …`; 8 interactions in 4 windows → 4 calls and no more; a dropping decision set that fits says no fallback; the impossible case (system prompt alone over budget) stays over with `expectFits: false`, bootstrap kept; `expectCompaction` checks no mutation, bootstrap, pairing, fit and determinism. Also options (`windowSize` 1–200, non-whole/out-of-range/unknown throw before a call), the registry entry and the production registry list. |
| The request shape keeps the cacheable prefix identical across window calls (tested) | Seam 3, 5 interactions with `windowSize` 2 → **3 calls**: each `request.systemPrompt === TRIAGE_WALK_PROMPT`, each `messages` exactly `[prefix, question]` of two `user` messages, no `maxOutputTokens`; `Buffer.from(JSON.stringify([systemPrompt, messages[0]]))` is **byte-equal across all three calls** (and the prefix text equal), while the three `questions` are all different, each naming only its window's ids (`i0, i1` / `i2, i3` / `i4`) and never the bootstrap sentinels or message text; `questions[1]` equals `triageWindowQuestion({window: 2, windows: 3, ids: ["i2","i3"]})`; the prefix is the documented `renderTriageSession` of the input (bootstrap tagged `[bootstrap]`, interactions tagged `[i0]`…`[i4]`, `toolCall c0a bash {"command":"ls 0"}`, `toolResult c0a (ok):` etc.); the prefix is identical again on a second run and between `windowSize` 20 and `windowSize` 1. At the Factory level (`test/compaction-triage-walk-factory.test.ts`) the faux trace's two `worker:compaction` requests show roles `["system","user","user"]` with **equal clipped prefix text** (the trace clips at 200 chars) and different questions `Triage window 1 of 2. It covers interactions: i0, i1.` / `Triage window 2 of 2. It covers interactions: i2, i3.`. |
| `npm test` (v2) and the v1 suite pass; at least one commit starting `T28: ` on branch `v2`; working tree clean | Full runs 3–9 above are on commit `964e5c7` (then this docs commit): **run 8 is 626/626 green in 316 s**; run 7 (260 s) failed only the documented `multi-task-e2e` flake and every other loaded run only the documented load-sensitive tests listed under "Flakes to fix in R3" (never a test ticket 28 added or touched; `git diff 30f9e4c..HEAD -- src web bin` is `src/compaction/` only). The in-process Factory file proves multi-call cost (`costMicros` 1000 for two 500-micro-USD calls, usage rows `aux:compaction:<session>:worker:1:1` and `:2`, Session totals 1 580 micro-USD, 6 requests), the token-budget block (the compaction's rows cross a 400-token budget while the Agents' own requests are 250), replay idempotence (a second run of the same compaction re-uses `aux:compaction:<session>:replay:1:1..3`, the store keeps 3 rows, totals unchanged, one compaction row), the production registry and `compactionStrategyList()` (`triage-walk` with `windowSize` 1–200 default 20), launch refusals (`invalid_compaction_option`, `compaction_model_required`, `unsupported_model`; nothing created) and the effective options persisted and reopened; `test/dashboard-triage-walk.test.ts` (2, Chromium) drives `triage-walk` + `windowSize` 2 from the launch form, sees the agent page's row (`data-strategy="triage-walk"`, `$0.001 (1000 micro-USD)`, the notes) and `windowSize 2` on the Session page, plus the default-20 path and the browser's bounds check. `cd v1 && npm test` 229/229; `node scripts/v2/smoke-run.mjs` exit 0; commits `964e5c7` and this docs commit start `T28: ` on `v2`; tree clean, `podman ps -a`/`podman images` empty, no FUSE mount, daemon or temp dir left. |

### 29 acceptance demo

The acceptance criteria measured on the submitted tree (branch `v2`, `TMPDIR=/dev/shm/tmp`, host Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/dev/shm` 62 GiB, `/` ~46 GiB free). The shared host was loaded through the whole ticket (load 1.5–7.9, and up to 74 on other sessions' accounts).

```
$ npm run typecheck                                          # clean (both projects)
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals         # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals     # clean
$ bash scripts/v2/check-glossary.sh                          # 286 files checked, no avoided term found
$ cd v1 && npm test                                          # 229 pass, rc=0
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs          # exit 0, 3 Sessions, unchanged

$ node --test test/compaction-handoff-restart.test.ts        # 14 pass (seam 3: no daemon, no Podman)
$ node --test test/compaction-handoff-restart-factory.test.ts # 5 pass, 1.6 s (in-process Factory, real SQLite)
$ node --test test/handoff-replay.test.ts                    # 5 pass, 0.04 s (the boundary rule alone)
$ node --test test/handoff-state.test.ts                     # 2 pass, 0.04 s (the Session state renderer)
$ TMPDIR=/dev/shm/tmp node --test --test-global-setup=test/global-setup.ts test/compaction-handoff-restart-e2e.test.ts
                                                             # 4 pass (real daemon + rootless Podman; 43 s, 84 s at load 5)
$ npm run build:web && node --test test/dashboard-handoff-restart.test.ts
                                                             # 1 pass, 21 s (Chromium)

$ TMPDIR=/dev/shm/tmp npm test                               # 657 tests, --test-concurrency=2 (626 + 31)
  run 1 (commit 0980ace, load ~5):                  654 pass, 1 fail — 624 s
        (parallel-tools-e2e span: 5 229 ms against a 6 000 ms bound — the documented load flake;
         it passes alone at 2 540 ms in-container / 3 738 ms wall)
  run 2 (commit bacd8f9, load 1.5–2.6):             **655 pass, 0 fail — 268 s** (green)
  run 3 (commit 1944d57, load 2.6→7.1, I/O burst):  652 pass, 3 fail — 946 s
        (environments-session 120 s wait; jobs-e2e grace; multi-task-tiers 120 s wait — all in the
         ticket 26/27/28 flake list, none in compaction code)
  run 4 (commit 1944d57, load 3.1→7.0):             654 pass, 1 fail — 574 s
        (jobs-e2e grace only)
  run 5 (commit 060209c, load 3.0→8.8):             653 pass, 2 fail — 820 s
        (jobs-e2e grace; parallel-tools-e2e span)
  --- then test/handoff-state.test.ts (+2 tests, 657 in all) and the counts in the docs ---
  run 6 (commit 78dd87f, load 2.2→11.9):            653 pass, 4 fail — 866 s
        (jobs-e2e grace; parallel-subagents-e2e "sa-2's reviewer accepted before sa-1's";
         parallel-tools-e2e span; session-e2e 120 s wait)
  run 7 (commit 78dd87f, load 1.1–3.8):             656 pass, 1 fail — 264 s
        (multi-task-e2e "the orchestrator is read-only": the documented `could not write hack.txt: exit code 1`
         instead of `/Read-only file system/` flake — the same failure as ticket 26's list and ticket 28's run 7)
  run 8 (commit 78dd87f, load 2.5–3.2):             **657 pass, 0 fail — 263 s** (green)
  run 9 (commit 8de6672, the submitted tree, load 2.0–3.2): **657 pass, 0 fail — 260 s** (green)
```

Two consecutive green full runs on the submitted tree (runs 8 and 9, 263 s and 260 s at load 2–3.2), and the new tests passed in every run including the loaded ones.

**The one recurring failure is pre-existing and proven so**: `test/jobs-e2e.test.ts` → "the idle grace period does not stop a Container with a live Job" asserts `daemon.output().includes("was stopped after") === false` over the **whole** daemon log (the item at the top of "Flakes to fix in R3"). It failed alone on this tree and, in a `git worktree` of the base commit `3b6dda8`, failed the same way (7/8 pass, same test) — so ticket 29 did not cause it and no assertion was touched. `git diff --stat 3b6dda8..HEAD -- src web bin` touches only `src/compaction/{index,provider,registry,types,handoff-restart}.ts`, `src/runtime/{types,pi-agent-runtime}.ts`, `src/sessions/{manager,handoff-replay,handoff-state}.ts`, `src/schema.ts`, `src/transcripts/transcript.ts` and `web/src/api.ts`; the whole-transcript readers (`inspectPhase`, the wait/Job/child lookups, usage dedupe, `consumed`) are unchanged and the e2e proved a `wait`, a tool call and a submission all work after a handoff.

The acceptance criteria, one by one:

- **Seam-3 test** — `test/compaction-handoff-restart.test.ts` (14 tests, `expectCompaction`'s invariants included: frozen input, bootstrap kept, pairing, fits, deterministic): the fresh context is the bootstrap + the note verbatim in its marked message + the Session state verbatim + the instruction to continue, with nothing of the old history; one note-writing call with `HANDOFF_NOTE_PROMPT` over the whole conversation (pending tail included); `handoff.entries` are exactly the three new messages with their purposes; bootstrap-only makes no call; a second handoff replaces the first fresh context and the writer reads the previous note; an empty/blank note becomes a placeholder; a throwing writer propagates; no model handle throws; the note (then the state) is clipped to the longest prefix that fits, with the one-character boundary checked, or the result stays over budget with one call; the registry entry.
- **The Agent continues after a restart and the old history no longer appears in requests** — `test/compaction-handoff-restart-e2e.test.ts` (real daemon, real rootless Podman, faux, window pinned to 12 000/2 000): a Session crosses the threshold, the note writer (`worker:compaction`) writes the note, the third and fourth worker requests carry `[system, opening, note, state, continue]` (the fourth is the same run's next request after a tool call); the sentinel `SENTINEL-OLD-HISTORY` is in the **second** request and in **no** request after the handoff; the transcript still holds the old history and the three marked entries; `submit_result`/`accept_result` still work and the Session completes. Plus a **second handoff** (two rows, two notes, only the second carried) and a **daemon crash after the handoff** (SIGKILL): the recovered Agent's requests are still the fresh context, the pre-handoff sentinel is still absent, one note, one row, one aux usage row, and the Session completes. A fourth e2e test puts a `wait` after a handoff: the timer wakes the Agent in the fresh context and the wake entry is delivered once.
- **`npm test` (v2) and the v1 suite pass; at least one commit starting `T29: ` on branch `v2`; working tree clean** — five `T29:` commits (`0980ace`, `fc5f2c9`, `265047c`, `bacd8f9`, `1944d57` plus the demo commit); run 2 green 655/655 in 268 s, runs 3–4 clean except the pre-existing jobs-e2e flake; v1 229/229; after every run `podman ps -a` and `podman images` were empty, no daemon processes, no temp directories left inside the sandbox, `git status` clean.

- **R3:** the Milestone 4 review and hardening. **No new feature** beyond the comparison
  harness R3 was told to add; **no ADR** (no architecture decision changed). Three
  product fixes are load-only behaviour (below: an idempotent file exec retried once, a
  failed `podman rm` retried once and logged, a mislabelled idle-stop log no longer
  written). Several assertions were replaced by equally strong or stronger
  condition-based ones and none was weakened. Choices for review:
  - **One silent exec failure was real, and the idempotent file tools now retry once**
    (`src/tools/generic.ts`: `execFile`, `isSilentFailure`). Reproduced under an I/O-loaded
    host (30 `yes` processes + `dd` churn, load 29–36): Podman returned **exit code 1 with
    empty stdout and empty stderr** for `write_file`'s `bash -c 'mkdir -p … && cat > …'`
    on a read-only mount, so the Agent read `could not write hack.txt: exit code 1` instead
    of the shell's `Read-only file system` (twice in 8 focused runs; the fix's own
    regression test is `test/tool-exec-retry.test.ts`). The retry runs the same argv once
    more only for the Factory's **idempotent** operations (`probe`, `writeInContainer`,
    `readInContainer`, `list_dir`, `read_image`), and only for exit code 1 with no
    stdout and no stderr at all, no timeout, no abort and no spawn error. `bash` is never
    retried (an Agent's command may have side effects); neither is the `rg` search (exit 1
    with no output means "no match") nor the probe's own exit 2 ("not there") nor the
    Job's signal execs. If the retry is silent too, the result is still `exit code 1`.
    **The assertion in `test/multi-task-e2e.test.ts` is unchanged.**
  - **A failed `podman rm` is retried once and logged** (`src/container/podman.ts`). A full run at load 23 exposed a second load-only failure: the paused grace test saw the Agent report its Container `stopped` while `podman ps -a` still listed it (95.9 s for that test). `PodmanContainer.remove()` ignored the result of `podman rm -f -t 0` (its 60 s timeout is killed like any other); the rm is now retried once and a failure that persists is logged ("could not remove it: …") so the Agent's state cannot silently disagree with Podman. `test/podman-remove-retry.test.ts` drives the real `PodmanRuntime` against a fake `PAT_A_MAT_PODMAN` binary: a first failure is retried, a clean removal runs once, a persistent failure is tried twice and logged.
  - **The two grace tests' Jobs are release-driven, and the grace tests wait out `podman ps`'s listing lag.** A fixed `sleep 6`/`sleep 8` Job could end before the test's own pause/check on a stalled host, and a pause posted after the scripted turns ran out failed the Session ("No more faux responses queued"). The Job command is now `sh -c 'while [ ! -f /scratch/release ]; do sleep 0.1; done; echo done'`, and the test creates `/scratch/release` in the Agent's `/scratch` bind mount on the host (`releaseJob` in `test/jobs-e2e.test.ts`) when it wants the Job over — so the 0.5 s grace and the paused-Agent checks are not racing a clock. The paused test also carries spare delayed turns for a pause that arrives late (once parked they are never consumed). After the stop, "the Container is gone" is a condition wait (`containersWithLabel` empty, and the id null in `wait-container-e2e`), not a single snapshot (run 3's failure: rm had returned but `podman ps` still listed it at that instant). Both grace tests are now ~4–5 s instead of 8–10 s.
  - **The grace flake's root cause was a log line, and it is fixed at the source**
    (`ManagedContainer.removing`, `#stopIdleContainer`). The idle grace in the test is
    0.5 s; a Checkpoint's freeze removes the worker's Container with `podman rm`, which
    under load takes longer than 0.5 s. `ManagedContainer.hasContainer` stays true until
    `podman rm` returns, so the idle timer fired during that removal, saw a Container,
    awaited the in-flight removal (no second `podman` call) and logged "the worker
    Container was stopped after 1 s of idleness". The old whole-log assertion
    `daemon.output().includes("was stopped after") === false` therefore failed
    **before** the Job in the test started: 5/5 focused runs at load 5.9–32.9 on the
    pre-R3 tree, the log line right after `froze Overlay worker into Checkpoint L0002`.
    With `removing` read by `#stopIdleContainer` (a stop that merely awaits another
    removal does not log), the **old** assertion passes 3/3 at load 5.5–31.4. The test
    still counts the stops around the Job's window (`idleStopsLogged` before and after
    the 1.5 s wait) and now also asserts the positive control (the stop IS logged once
    the Job is over) in both grace tests. The 0.5 s test grace is untouched.
  - **The parallel-turn timing assertions are load-independent.** The three 2 s bash
    calls now record `saw all <ms>` after they have all seen each other (the existing
    proof of overlap), and the parallel window is `lastEnd − firstSynced < 4500 ms`
    (in the Container's clock; previously `insideSpan < 4500` from the first start,
    which included Podman's exec start-up, and a daemon wall `< 5000`). The daemon turn
    wall is bounded by `6000 + warmWallMs` where `warmWallMs` is the same turn's
    one-call warm turn: a sequential run would be ≥ 6 s plus 3× that overhead. The
    mixed turn's `bash` (`mix-0`) now waits for `new.txt`, which `mix-3` (`write_file`)
    creates **in the same turn**, and must print `saw-new.txt`: an overlap proof that
    does not depend on the host's speed (sequentially it would print `missed-new.txt`).
    The old `mixWallMs < 5000` is gone (it was the 7 196 ms flake); the six calls still
    report in call order with the failing read as an error result and the bash after it
    still runs.
  - **`parallel-subagents-e2e`: the workers hold their Containers until the test has seen
    them (second pass, after the advisor's probe).** The first R3 fix ("both live and
    both Containers in one poll") was not enough: on the submitted tree the test still
    failed once in a full run (665/666 at load 2.6–5.2, 240 s timeout) and once in 3
    focused runs (load 4–5). The probe found the cause: `podman ps`
    (`containersWithLabel`) takes 0.1–16 s per call on a loaded host while the two
    worker Containers coexisted only ~1.5 s (both present at t=0 and 716 ms,
    `sa-1.worker` gone at 1 508 ms); one slow `podman ps` missed the window, and once
    both children finished the condition could never become true again, so the poll ran
    into its 240 s deadline. Now each child worker's second turn is a `bash` call that
    blocks on `/scratch/release`; the test polls one condition — both Subagent records
    non-terminal **and** both `-sa-N.worker` Containers in one `podman ps` — while the
    workers stay blocked, then writes the two release files in the children's `/scratch`
    bind mounts on the host and the children finish normally (ignored build output,
    submit, reviewer, integration). The poll throws at once if the Session is terminal
    or a child failed (nothing but the test can release them), so a failure costs seconds
    instead of 240 s. The blocking bash's `timeoutMs` is 600 s (longer than the poll's
    240 s deadline, so a worker cannot time out before the test has looked); the file's
    local `until` deadline is 240 s like the other waits. Strength is kept: both
    Containers are seen in one `podman ps` listing while both Subagent records are live,
    and the earlier assertions (separate Overlays, nothing integrated yet) are unchanged.
    Evidence: the old test, 5 focused runs under I/O + CPU churn at load 3.9→36.9 — 103 s
    pass, 277 s pass (its inner wait took 206 s), **timed out at 360 s** (`Promise
    resolution is still pending but the event loop has already resolved`), 143 s pass,
    66 s pass; the new test, 5 focused runs at load 4.7–18.2 — **all pass**, test times
    25.7 s, 32.8 s, 139.5 s (the 18.2 spike), 32.2 s, 32.4 s, plus one more pass on the
    final file (22.9 s); the three full runs below are the rest.
  - **`podman ps` lag and cross-file process markers (found while re-working the flake).**
    `waitForNoContainers(label, message?, timeoutMs = 120_000)` in `test/helpers/podman.ts`
    replaces 29 bare `assert.deepEqual(await containersWithLabel(...), [])` assertions in
    nine files (`container-lifecycle`, `environments-cache`, `environments-session`,
    `jobs-e2e`, `parallel-tools-e2e`, `recovery`, `session-control`, `session-e2e`,
    `skills-e2e`): "no Container is left" is a condition with a deadline, because
    `podman ps` can still list a Container whose `rm` has returned (the paused-grace
    finding). `container-lifecycle`'s existing local helper (60 s) stays. And the long
    `sleep 47` marker five files matched with a global `pgrep -f 'sleep 47'` could see
    another file's Container process when two files ran side by side under
    `--test-concurrency=2` (a focused 5-file run hit exactly that in `session-control`'s
    abort test: `slee[p] 47` found recovery's in-flight command): each file now has its
    own duration (`sleep 45/44/46/43/42`) and its own pattern. No assertion was weakened.
  - **`wait-container-e2e`: no by-name inspect race.** The 30 s grace (shortened to
    1.5 s once the mount list is captured) keeps the Container up while `containerId`
    and `containerMountsOf(<that id>)` read it; the worker's submit turn has
    `delayMs: 2500`, so after the wake the restarted Container is up while its mounts
    are read by the new id, and `restarted !== runningId` replaces a second by-name
    check. The "one Container before the grace runs out" assertion stays.
  - **Wait budgets** (`test/helpers/daemon.ts`, `test/helpers/session.ts` and the named
    files): `waitFor`/`waitForStatus` default 240 s, daemon start 120 s, provider-limits
    Session waits 120 s (`waitForQueued` 120 s), `waitForJob` 120 s, recovery's explicit
    waits 120 s, browser locator waits ≥ 60 s. The `abort` latency assertions
    (`< 5_000`, far below the 30 s backoff) are unchanged.
  - **Docs corrected** (review findings, no decisions changed): `docs/v2/api.md`'s
    compaction heading and registration sentence still said tickets 26–28 and three
    strategies (now 26–29 and four), the Slot binding's options list omitted
    `triage-walk`'s `windowSize`, three paragraphs still spoke of tickets 24/25/26 in
    the future tense, and the bundled-skill note read as if ticket 18 had not landed;
    `docs/v2/compaction.md` gained the comparison section; README gained "Comparing
    compaction strategies"; `AGENTS.md`'s `scripts/v2/` line names the new tooling;
    `scripts/v2/check-glossary.sh` now scans `docs/v2/compaction.md` and `*.mjs`
    scripts (294 files, no avoided term). No ADR text changed.
  - **Dead-code / TODO sweep:** no TODO/FIXME in `src`, `web/src`, `bin` or `scripts/v2`.
    No dead exports (the two scan hits by convention are `globalSetup`/`globalTeardown`
    and the documented `type WorkflowRunResult`). `--noUnusedLocals` clean for both
    projects.
  - **What R3 did not change:** any strategy, the framework, `wait`, the event bus,
    Background Jobs, the Workflow engine, the Dashboard or the CLI. The M4 summary's
    "known gaps" and "revisit" list are the review's honest output.

### R3 acceptance demo

The Milestone 4 review in one sitting: what R3 ran, what it found and what it
fixed. (This host: Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, Chromium
161 from Playwright 1.66.1, `/dev/shm` 62 GiB; the host is shared and its load
is recorded with every run; every full run used `TMPDIR=/dev/shm/tmp`.)

```
$ npm run typecheck                      # clean (daemon and Dashboard)
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals      # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals  # clean
$ bash scripts/v2/check-glossary.sh      # 294 files checked, no avoided term found

$ node scripts/v2/compare-compaction.ts  # 50 ms, offline: no daemon, Provider or Podman
  compaction strategy comparison (offline, deterministic) — R3
  transcript: scripts/v2/fixtures/long-transcript.jsonl — 87 entries → 87 messages replayed
  budget: context window 32768, max output 4096 → output reserve 4096, prompt budget 28672 tokens
  options: truncation (no options) · threshold-summary thresholdPercent=80 oldestPercent=50 · triage-walk windowSize=20 · handoff-restart (no options)
  compaction model: offline scripted answers (no network, no daemon, no Provider)
  tokens: estimateMessagesTokens: sum of ceil(JSON.stringify(message).length / 4) per message

  strategy           messages  tokens         reduction  over budget?  model calls
  -----------------  --------  -------------  ---------  ------------  -----------
  truncation         87 → 87   54721 → 7979   85.4%      no            0
  threshold-summary  87 → 46   54721 → 27350  50.0%      no            1
  triage-walk        87 → 53   54721 → 26848  50.9%      no            2
  handoff-restart    87 → 5    54721 → 563    99.0%      no            1

$ TMPDIR=/dev/shm/tmp npm test           # 666 tests in 118 files
  664-test runs before the last fixes:
  run 1 (working tree of 9291ed0): 664 pass, 0 fail — 272.7 s at load 1.1–4.4
  run 2 (5d3864b):                 664 pass, 0 fail — 270.8 s at load 2.2–4.0
  run 3 (6cf740c):                 664 pass, 1 fail — 906.6 s at load 4.8–23.1
    the one failure was the paused grace test at the load peak (`podman rm`
    had failed or timed out and its result was ignored); fixed in c1ebab5; re-run:
  first fix (`c1ebab5`, before the advisor's re-review), three consecutive full runs:
  run A: 666 pass, 0 fail — 260.6 s at load 1.7–8.2
  run B: 666 pass, 0 fail — 267.0 s at load 2.7–4.1
  run C: 666 pass, 0 fail — 704.3 s at load 2.7–26.8 (a spike to 26.8 mid-run)
  after the second pass (`582eaf2`), three consecutive full runs:
  run A: 666 pass, 0 fail — 594.1 s at load 1.5–3.5 (a slow I/O window)
  run B: 666 pass, 0 fail — 268.2 s at load 2.0–2.7
  run C: 666 pass, 0 fail — 955.6 s at load 2.2–29.1 (a spike to 29 mid-run)

$ cd v1 && npm test                      # 229 pass, 0 fail — 1.9 s
$ node scripts/v2/smoke-run.mjs          # exit 0, 32 s at load ~2–4
    (three Sessions: the M1 one-shot, the planned one-shot with its Plan and
     amendment, the multi-task with a Conflict and the integration worker)

after the runs: podman ps -a / podman images empty, no pat-a-mat-* directory
under /dev/shm/tmp, no daemon process, git status clean
```

**Before/after evidence for the flake fixes:**

| Flake (recorded by) | Before R3 | After R3 |
| --- | --- | --- |
| `jobs-e2e` grace whole-log assertion (26/27/28) | focused loops on the pre-R3 tree failed **5/5** at load 5.9–32.9 (the idle stop logged during the Checkpoint's own `podman rm`) | the product fix (`removing`): the **old** assertion passes **3/3** at load 5.5–31.4; the new tests count stops in the Job window and assert the stop after the Job ends; the Jobs are release-driven |
| `multi-task-e2e` read-only orchestrator (26) | silent Podman exec (exit 1, no output) reproduced **2/8** focused runs at load 29–36 under I/O churn | the assertion is unchanged; the idempotent file exec is retried once (`test/tool-exec-retry.test.ts`, 5 tests) |
| `parallel-tools-e2e` spans and mixed turn (27/28) | fixed wall thresholds (`turnWallMs < 5000`, `insideSpan < 4500`, `mixWallMs < 5000`; the mixed turn saw 7 196 ms) | a `synced` timestamp after all three calls saw each other; `parallelWindow < 4500 ms` from `firstSynced`; `turnWallMs < 6000 + warmWallMs`; the mixed turn's bash waits for a `write_file` of the same turn (`saw-new.txt`) — no fixed wall bound |
| `parallel-subagents-e2e` both Containers (28) | a live check, then a separate snapshot; the first R3 fix polled both in one iteration, but `podman ps` can take 0.1–16 s while the worker Containers coexisted ~1.5 s (the advisor's probe), so it still failed ~30 % (1 full run at load 2.6–5.2, 1 of 3 focused runs at load 4–5) | each child worker blocks in a `bash` on `/scratch/release`; one poll needs both Subagent records live **and** both `-sa-N.worker` Containers in one `podman ps` while they stay blocked; the test then releases them, and fails at once if the Session goes terminal. Old code: 5 focused runs under churn at load 3.9→36.9 → 103 s, 277 s (inner wait 206 s), **timeout at 360 s**, 143 s, 66 s. New code: 5 focused runs at load 4.7–18.2 → all pass (25.7 s, 32.8 s, 139.5 s at the 18.2 spike, 32.2 s, 32.4 s) + 1 more (22.9 s) |
| `wait-container-e2e` container-id race (28) | `podman inspect` by name after the wait began, 1.5 s grace | 30 s grace while id and mounts are captured, then 1.5 s; inspect by the captured id; a 2.5 s submit delay keeps the restarted Container up; `restarted !== runningId`; the empty list is a condition wait |
| `provider-limits` 30 s / 20 s waits | fixed 30 s / 20 s status budgets | 120 s (and `waitForQueued` 120 s); the abort-latency assertions are unchanged |
| `recovery`, `session-e2e`, `environments-session`, `multi-task-tiers`, `skills-e2e` 60–120 s waits | helper defaults 120 s, daemon start 60 s | `waitFor`/`waitForStatus` default 240 s, daemon start 120 s, explicit waits 120–180 s |
| `dashboard-lifecycle`, `dashboard-sources`, `dashboard-providers` browser waits | 10–30 s locator waits | 60 s everywhere in the dashboard and setup browser tests |

**What R3 changed** (review and hardening only):

| Area | Before | After |
| --- | --- | --- |
| `src/tools/generic.ts` | a Podman exec that lost its output gave `exit code 1` | `execFile`/`isSilentFailure`: an idempotent file exec that returns exit 1 with no stdout and no stderr is retried once; `bash`, `rg` and the Job signals are never retried |
| `src/container/managed.ts` + `#stopIdleContainer` | an idle stop could log during a Checkpoint's own `podman rm` | `ManagedContainer.removing`; a stop that only awaits another removal does not log it |
| `src/container/podman.ts` | `podman rm`'s result was ignored (a failure or timeout at load 23 left the Container listed while the Agent said stopped) | retried once; a persistent failure is logged |
| `jobs-e2e` grace tests | fixed `sleep 6`/`sleep 8` Jobs, whole-log and single-snapshot assertions | release-file Jobs, stops counted in the Job window + a positive control, a condition wait for the empty container list, spare turns for a late pause |
| `podman ps` lag / process markers | 29 bare "containers empty" asserts; five files sharing a global `sleep 47` marker | `waitForNoContainers` in `test/helpers/podman.ts` for all of them; per-file `sleep 45/44/46/43/42` markers and patterns |
| `parallel-subagents-e2e` (second pass) | the poll needed both live + both Containers inside a ~1.5 s window that a slow `podman ps` missed | the workers block in a `bash` on `/scratch/release` until the test has seen both; then released; fails fast if the Session ends |
| `scripts/v2/` | no comparison tool | `compare-compaction.ts`, `fixtures/long-transcript.jsonl` (237 967 bytes), `make-transcript-fixture.mjs`; `scripts/**/*.ts` added to `tsconfig.json` |
| tests | 657 | **666** (+5 `tool-exec-retry`, +2 `compare-compaction`, +1 `ManagedContainer` removal, +1 `podman-remove-retry`) |
| glossary check | scanned 290 files (not `compaction.md`, not `.mjs`) | 294 files: `docs/v2/compaction.md` and `*.mjs` scripts added |
| docs | api.md's compaction heading/registration/options stale, three future-tense paragraphs, a future-tense skills note; no comparison docs | fixed; README "Comparing compaction strategies", `docs/v2/compaction.md` "Comparing the strategies (R3)"; `AGENTS.md` scripts line |
| dead code / TODOs | — | no TODO/FIXME in `src`, `web/src`, `bin`, `scripts/v2`; no dead exports (reference scan: only the Node hooks `globalSetup`/`globalTeardown` and the documented `type WorkflowRunResult`); `--noUnusedLocals` clean both projects |

**What is still for the human:** the R3 decision bullet above (the retry's
scope, the `removing`/`rm`-retry product fixes, the wait budgets, the synthetic
fixture, the docs corrections) plus the M4 summary's revisit list below.


- **R4:** the Milestone 3 review and hardening. **No new feature, no ADR** (no
  architecture decision changed). R4 reviewed tickets 30–33 as one system
  against the fake GitHub, fixed five seams with regression tests, fixed the
  smoke run's pre-existing race, wrote `docs/v2/github-setup.md` with a
  doc-consistency test, and corrected the stale M3 paragraphs of `api.md`.
  Choices for review:
  - **A finished Binding ignores every later event** (`#onGitHubEvent` returns
    when `binding.state !== "open"`). Before: a `merged` Binding that later
    received a `closed` event was rewritten to `closed`, and a comment arriving
    for a merged Binding on a live Session still created a wake row. The docs
    already said the Factory ignores later events for a finished Binding; now
    the code does. `test/github-watch-factory.test.ts` asserts a still-live
    Session: the merged Binding stays `merged` with its `finishedAt`, a `closed`
    event and a comment add no wake row and no transcript entry.
  - **One `merged` event whatever order a timeline lists its events.** The
    poller sorted the timeline by id and could emit `closed` (lower id) and
    then `merged`. Now a pending `closed` is replaced by `merged`. Policy
    choice, not a new feature: a merge is what happened. `test/github-polling.test.ts`
    replays a timeline whose `closed` id is above the seeding cycle's last id
    and below the `merged` id.
  - **The notifications cursor is per identity token.** `PollingEventSource.#since`
    was one string for every token group, so identity A's newer notification
    advanced identity B's `since` and B's older unread notification was never
    returned — B's watched resource was then never marked active and its events
    were lost. It is now `Map<token, string>`. `test/github-polling.test.ts`
    runs two targets with two tokens against recorded responses (A's 11:00 and
    B's 10:30 notifications) and asserts B's comment is delivered and each
    identity's next `since` is its own newest.
  - **A Binding that cannot be made fails its Subagent instead of hanging its
    parent.** In `#runOneSubagent`, a failed `#bindResource` (GitHub 500/404,
    or another Session binding the issue in between) used to throw before the
    Subagent record existed; inside a background batch the rejection skipped
    `#childFinished`, so an epic's orchestrator waited in `wait { for:
    ["child_finished"] }` for a child that would never report. Now the Subagent
    is recorded `failed` with the reason and its outcome reaches the parent as
    any failed child does (the foreground `runSubagent` path gets an outcome
    too rather than an exception in the transition). `test/epic-factory.test.ts`
    injects a 500 on `GET /repos/example/project/issues/3` (`FakeGitHub.errors`,
    new and additive in `test/helpers/github.ts`) and asserts the failed
    record, no Binding, the `child_finished` wake naming the reason, and the
    Session still completing when the other issue's pull request is merged.
  - **`watch`'s draft answer tells the truth.** It said "the Operator is
    notified when it is ready", which nothing does for a draft (and the gap is
    listed in `api.md`): now "no `pr_ready` notification is raised for a draft,
    and nothing polls it for that change. Mark it ready yourself (`gh pr ready
    <number>`)…". The existing assertion on "It is a draft, so it is not ready
    for review yet" stays and the same test asserts the absence of the old
    promise.
  - **The smoke run's multi-task race.** `scripts/v2/smoke-run.mjs` polled the
    Session page until every Subagent node was `completed` and then read
    `data-integration`; a Subagent is `completed` when its own Workflow accepts
    the work and the batch's Integration is a separate write a moment later.
    Reproduced on the pre-R4 tree `b9a72d2`: exit 1 in 32.5 s with `sa-3
    should have integrated: {"count":1,"status":"completed","integration":"none"}`
    (daemon log: `Subagent sa-3 completed: sa-3 ok` then `integrated Checkpoint
    L0004`). The wait now requires every node completed **and** its Integration
    reported, and the assertions read that snapshot; exit 0 in 28.7 s after.
    No assertion was relaxed and the cleanup is unchanged.
  - **The guide and the test that keeps it honest.**
    `docs/v2/github-setup.md` is the human procedure; every route in it is
    answered by a running daemon in `test/github-setup-guide.test.ts`, every
    Dashboard fragment/test id is checked against `web/src`, the two field
    tables are compared with the `Project` and `GitIdentity` schemas, its three
    JSON examples are checked with `Value.Check`, its error-code table against
    `src/`, and every REST path and `gh` command against `src/github/api.ts`,
    the bundled skill and the Workflows. The token permissions are **derived**
    from those calls and the guide says which two rows (Notifications, the
    issue-dependencies endpoints) cannot be verified from this sandbox and must
    be confirmed in GitHub's UI — no invented certainty. The guide is linked
    from README and `docs/v2/smoke-test.md` and scanned by the glossary check.
  - **The advisor's follow-up (after R4's first submission).** Two real
    findings, both fixed with a failing-first test where a test could hold
    them: (a) the guide's §7 printed `pat-a-mat launch --epic … --project
    pat-a-mat …` and then said the CLI has no `--project` flag — `--project`
    is not a launch option (exit 2, `unknown option for launch: --project`),
    and because an epic needs a Project (its GitHub repository and identity)
    the CLI cannot launch one at all today. §7 now gives the `POST
    /api/sessions` JSON and curl for an epic launch plus a paragraph saying
    why `pat-a-mat launch` cannot do it yet; §9, `docs/v2/smoke-test.md`,
    README and the M3 summary say the same, and api.md's ticket-33 record and
    "Deliberately not here yet" say the `--epic` option is unreachable until
    the CLI has `--project`/`--identity`. `test/github-setup-guide.test.ts`
    gained a ninth test: every `pat-a-mat <command> … --<flag>` the guide
    prints must name a command of `src/cli/spec.ts` with every flag declared
    for it (a flag named in another code span's prose is not attached; putting
    `--project` back into §7 fails it: "pat-a-mat launch declares --project (it
    declares …)"). (b) The poller's resource-state backstop could leave a
    pending `closed` before a `merged` when a merged pull's timeline named only
    `closed` — with the finished-Binding guard the Binding would then stay
    `closed`; the backstop now replaces a pending state event of the other
    kind (one `merged` event), with a new poller test that fails without it.
    Also `api.md`'s bundled-skill count is **eight** recipe files (R4 had
    written "nine" while listing eight; the folder holds eight).
  - **The docs corrections**: `api.md`'s bundled-skill file list (it still
    named five files), the Tombstone's `project`/`prLinks` ("null today"),
    the notifications table's `session_blocked` row, the dedupe-key list, the
    inbox's blocked bullet, the polling section's cursor and merge ordering,
    and the missing `--project`/`--identity` CLI flags in "Deliberately not here
    yet".
  - **`check-glossary.sh`**: the guide is scanned, and the avoided
    Agent-definition word's pattern is word-bounded so GitHub's own **Personal
    access tokens** is not a hit (it had matched the word as a prefix). The
    avoided word and its plural are still reported.
  - **Fixture adaptations, all additive, no assertion weakened:**
    `test/helpers/github.ts` `startFakeGitHub` gained `errors: Map<string,
    number>` (a `<METHOD> <path>` failure override, checked after the bearer
    token); `test/github-watch-factory.test.ts` gained one test and two
    assertions in the draft test; `test/github-polling.test.ts` gained two
    tests; `test/epic-factory.test.ts` gained one test; the new
    `test/github-setup-guide.test.ts` (9 tests, the ninth added after the
    advisor's follow-up). No existing test file's
    expectations changed.
  - **What R4 did not change:** any feature, the workflow engine, the poller's
    60 s default, the Allowlist's meaning (trust only; no command gate), the
    Dashboard (no epic field, no Bindings page) or the CLI (no `--project`, no
    `--identity`), the bundled skill (no text changed except `watch`'s tool
    answer, which is code), the ADRs. Its known-gaps list and revisit list are
    in the M3 summary below.
  - **What is still for the human:** the M3 summary's revisit list below (the
    `@mention` commands of ticket 34; a draft→ready re-observation; a webhook
    `EventSource` / GitHub App; Dashboard and CLI surfaces for Projects, epics
    and Bindings; checking the token's permission names, in particular
    Notifications and the issue-dependencies endpoints, against a real
    fine-grained token; refreshing an older data directory's bundled
    `planner.md`; a two-identity end-to-end test; an epic run that follows a
    real planner Session rather than seeded fake issues).

### R4 acceptance demo

The Milestone 3 review in one sitting: what R4 checked, what it found, what it
fixed. (Host: Pop!_OS 24.04, Node 26.15.1, rootless Podman 4.9.3, `/` 43 GiB
free, `/dev/shm` 62 GiB, `/dev/shm/tmp` as `TMPDIR`; the host was quiet this
session — load 0.45–2.4 during the runs.)

```
$ npm run typecheck                                    # clean (daemon and Dashboard)
$ npx tsc -p tsconfig.json --noEmit --noUnusedLocals    # clean
$ npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals # clean
$ bash scripts/v2/check-glossary.sh                     # 361 files checked, no avoided term found
$ reference scan (ad-hoc, not in the repo)              # exported names occurring only at their
                                                        # declaration: none (globalSetup/globalTeardown,
                                                        # WorkflowRunResult included)

$ TMPDIR=/dev/shm/tmp npm test                          # 759 tests in 135 files, 286.7 s (4m48s)
                                                        # at load 0.45 → 1.52; 759 pass, 0 fail
                                                        # again on 31687b2: 759/759 in 486.9 s at load 2.4–3.7
                                                        # after the follow-up (761 tests) at load 7.8–12.6:
                                                        # 759/761 in 12m25s — the two failures are the
                                                        # pre-existing load-sensitive multi-task-e2e read-only
                                                        # orchestrator and provider-limits queued wait; both
                                                        # files 15/15 green alone in 4m09s at load 5.4–9.3
                                                        # on the submitted tree (8a8cfd1, load 2.1–8.0):
                                                        # 760/761 in 12m32s — parallel-subagents-e2e's
                                                        # "sa-2's reviewer accepted before sa-1's"; 4/4
                                                        # green alone in 2m20s at load 1.8–2.2
$ cd v1 && npm test                                     # 229 pass, 0 fail (1.9 s)

$ node scripts/v2/smoke-run.mjs                         # pre-R4 tree (b9a72d2, 32.5 s):
                                                        #   exit 1 — sa-3 should have integrated:
                                                        #   {"count":1,"status":"completed","integration":"none"}
                                                        # after (f0dc350, 28.7 s): exit 0
                                                        # (8a8cfd1, 1m15s at load 2): exit 0
                                                        #   multi-task: tree: sa-1 completed/applied,
                                                        #   sa-2 completed/conflict (shared.txt),
                                                        #   sa-3 completed/applied (Tier integration)

after every run: podman ps -a / podman images empty, no pat-a-mat-* temp directory
left, no daemon process, git status clean
```

**New tests (14; suite 761 = 747 + 14; the first two full runs below were on
759, before the advisor's follow-up added the CLI check and the poller edge):**

| File | Added | What it pins |
| --- | --- | --- |
| `test/github-watch-factory.test.ts` | 1 test + 2 assertions | a merged Binding stays merged and wakes nothing on a later `closed`/comment while the Session is live; `watch`'s draft answer raises no false promise |
| `test/github-polling.test.ts` | 3 tests | one `merged` event when the timeline lists `closed` below `merged`, and one when a merged pull's timeline names only `closed` (the backstop replaces the pending close); two identities keep their own notifications cursor |
| `test/epic-factory.test.ts` | 1 test | an issue worker whose Binding cannot be made fails and its outcome wakes the orchestrator |
| `test/github-setup-guide.test.ts` | 9 tests | the setup guide against the code (routes, fragments, test ids, field tables, JSON examples, error codes, REST paths, `gh` commands, CLI commands and flags, permissions, env vars, skill files, links) |

**Before/after evidence for the five seam fixes** (`src/` stashed, the new test
files kept): `test/github-polling.test.ts` + `test/github-watch-factory.test.ts`
+ `test/epic-factory.test.ts` on the unfixed tree — 31 tests, **4 failed**:
the finished-Binding test, the two-identity cursor test, the draft-text
assertion and the epic binding-failure test (30 s timeout: no wake). The
closed-before-merged test first passed by accident because its injected
`closed` id (8999) was below the seeding cycle's last event id (9001) and was
skipped; with ids 9002/9003 it fails on the unfixed tree and passes on the
fixed one (15/15 after).

**Dead code / TODO sweep:** no TODO/FIXME in `src`, `web/src`, `bin`,
`scripts/v2`; no dead exports (reference scan); `--noUnusedLocals` clean for
both projects.

**What R4 changed** (review and hardening only):

| Area | Before | After |
| --- | --- | --- |
| `#onGitHubEvent` (`src/sessions/manager.ts`) | a finished Binding could be rewritten `merged`→`closed`; a comment after the merge still woke a live Session's Agent | a Binding that is not `open` ignores every later event; a merged Binding is final |
| `PollingEventSource` (`src/github/event-source.ts`) | one global `since` for every identity; a timeline with `closed` before `merged` by id emitted two events | `since` per token; a pending `closed` is replaced by `merged` |
| `#runOneSubagent` (`src/sessions/manager.ts`) | a failed Binding threw before the record existed; a background batch's rejection skipped `#childFinished` and the orchestrator slept forever | the Subagent is recorded `failed` with the reason and its outcome wakes the parent |
| `watchAcceptedText` (`src/github/watch.ts`) | promised an Operator notification for a draft nothing raises | states no `pr_ready` is raised for a draft and to mark it ready with `gh pr ready` |
| `scripts/v2/smoke-run.mjs` | waited for `data-status="completed"`, then read `data-integration` (race, reproduced) | waits for completed **and** Integration reported; assertions read that snapshot |
| `docs/v2/github-setup.md` | — | the human setup guide (token permissions derived from the calls, branch protection, identity, Project and Allowlist, what is not built, how to verify without GitHub, error codes, checklist) |
| `test/github-setup-guide.test.ts` | — | the guide checked against the daemon, `web/src`, the schemas and the API/skill sources |
| `docs/v2/api.md` | bundled-skill list of five files; Tombstone "null today"; session_blocked/dedupe/inbox stale; polling cursor global; CLI flags absent from "Deliberately not here yet" | corrected |
| `scripts/v2/check-glossary.sh` | did not scan the guide; the avoided Agent-definition word's pattern matched "Personal access tokens" as a prefix | scans the guide; the pattern is word-bounded (`\b…\b`) |

**What R4 did not do** (left for the human / later tickets, see the M3
summary): no `@mention` commands, no webhook `EventSource`, no GitHub App, no
Dashboard epic field or Bindings page, no `--project`/`--identity` CLI flags,
no draft→ready re-observation, no write through the GitHub API client, no merge
path.

### 34 acceptance demo

Ticket 34's two acceptance criteria, each with the test that proves it and what
the test asserted (all on the committed tree, branch `v2`, with
`TMPDIR=/dev/shm/tmp npm test`):

| Acceptance criterion | The test | What it asserts |
| --- | --- | --- |
| **End-to-end tests with the fake EventSource for all four cases: start, route, a repo that is not a Project, a user not on the Allowlist** | `test/mention-e2e.test.ts` (1 test, one spawned daemon, real rootless Podman, the loopback fake GitHub API, the local bare repository behind `git http-backend` on the host's non-loopback IPv4, and `PAT_A_MAT_EVENT_SOURCE=fake:<jsonl>`), backed at the Factory seam by `test/mention-factory.test.ts` (14) | **start:** `@pat-a-mat-bot one-shot "Add the missing test"` from `@octocat` on unbound issue `example/project#12` produced one Session with `project: "widget"`, `identity: LOGIN`, `workflow: "one-shot"`, `prompt: "Add the missing test"`, `model: "faux/m1"`, the Project's recipients, `environment: "default"` and `autoApproveFinal: false`; `GET /api/bindings` and the store's `getBindingByResource("github.com","example","project","issue",12)` both returned the issue Binding with `agent: "worker"`, `title: "Add the missing test"`, `state: "open"`; the Sandbox was cloned over the authenticated HTTP remote (`sandbox: cloned http://…/example/project.git`, every git request `auth: "good"`); the worker then `watch`ed PR #1 and waited. **route:** a mention on the bound pull request and one on the bound issue reached the worker as two human messages (`origin: "github"`, `purpose: "human"` with the matching `humanMessageId`), the text framed `## GitHub @mention on … from @octocat (on the Allowlist)`, the transcript entry headed `## Message from GitHub`; still one Session, two Bindings (issue + pull request), no GitHub comment posted; the worker submitted, its reviewer accepted and the Session waited for Final approval (the Operator's approval then completed it). **a repo that is not a Project:** `@pat-a-mat-bot one-shot "…"` on `someone/other#3` from `@octocat` — with the Project's `replyToMentions` turned **on** — made **no** new GitHub request (the fake API's request log was unchanged), posted **no** reply (`fakeApi.comments` unchanged), started no Session and passed on no message; the log line says "the repository is not a Project". **a user not on the Allowlist:** a command from `@mallory` on unbound `example/project#14` started nothing and got exactly one polite reply (one recorded `POST /repos/example/project/issues/14/comments` carrying the identity's token and the reply as its JSON body); with the Allowlist emptied (`PUT /api/projects/widget {allowlist: []}`) `@octocat`'s command started nothing either and got the same reply. Plus the durable claim: the same comment emitted twice posts one reply; a **daemon restart** on the same data directory (whose fake `EventSource` re-reads the whole event file) replays every mention, each refused as "handled already", with one Session, three replies and two human messages still. `fakeApi.requests` all carry `Bearer <token>` on `127.0.0.1` and the daemon log never names `api.github.com`. |
| **Test: the command parser handles quoting and unknown workflows with a helpful reply** | `test/mention-parser.test.ts` (8 tests, pure: no daemon, no Podman, no network), plus the reply path in `test/mention-factory.test.ts` and `test/mention-e2e.test.ts` | **Quoting:** double quotes with `\"`, `\\`, `\n`, `\t`; single quotes with `\'`; multi-line quoted instructions; a fenced block (with and without an info string, closed by a longer fence); the rest of the line unquoted; text before the mention and after the instructions ignored; an unknown backslash kept as written; the first mention of the bot wins; every Workflow this build runs is accepted. **Malformed:** nothing after the mention, no Workflow name, no instructions, an unclosed `"` or `'`, empty quotes or fence, an unclosed fence — each refused with a reason. **Unknown Workflow** (`shenanigans`, `One-Shot`, with or without instructions) → `unknown-workflow`, whose reply says "There is no Workflow called `shenanigans` here, so nothing was started", spells the syntax `@<bot> <workflow> "<instructions>"` out and names **every** Workflow (`one-shot`, `planned-one-shot`, `multi-task`, `planner`, `epic-issue`); the malformed reply names the reason, the syntax and the Workflows too. **The reply path:** `test/mention-factory.test.ts` asserts the reply is one recorded `POST /repos/example/project/issues/14/comments` with the identity's token, the body naming the Workflows, that the mention record says `replied` with the reply's comment id, that a replay posts nothing (`mention:1001 … was handled already`), and that a restart on the same data directory posts nothing either; `test/mention-e2e.test.ts` does the same against a spawned daemon. |

Other checks run on the committed tree:

- `npm test` → **789/789** on the submitted tree `43ba5c5` (283.0 s at load 0.2–0.4 with
  `--test-concurrency=2`, `TMPDIR=/dev/shm/tmp`, empty image store; `podman images` and
  `podman ps -a` empty afterwards, no `pat-a-mat-*` temp directories, no daemon or
  Container left); 787/787 twice on the tree before the advisor's review;
- `cd v1 && npm test` → 229/229;
- `node scripts/v2/smoke-run.mjs` → exit 0;
- `npm run typecheck` and `npx tsc --noEmit --noUnusedLocals` → clean on both projects;
- `bash scripts/v2/check-glossary.sh` → 373 files, no avoided term.

Deviations and decisions are in **Decisions for human review → 34**; the new ADR
is `docs/adr/0014-mention-commands-are-their-own-event-and-the-factory-decides.md`.
Nothing in the Out of Scope list was built: no GitHub App, no webhook, no merge,
no stacked pull requests.

## Milestone summaries

### M1: factory core (tickets 01–17)

The milestone's acceptance, in one paragraph: one long-running **Factory**
daemon on the machine runs a whole one-shot **Session** end to end on the
**faux** Provider — a **worker** writes a file in a real rootless Podman
**Container**, submits, a **reviewer** reads it and accepts, the **Operator**
gives **Final approval**, the **Sandbox** is exported and archived — and
everything around it (Providers and **Provider limits**, **Secrets**,
**Environments**, the skill library, usage and cost, disk and **retention**,
notifications, the CLI, the service file and the first-run setup) is
configured and watched from the one **Dashboard**, with no API key, no GitHub
and no SMTP anywhere in the tests or in the smoke run.

#### What works

- **The Factory and its data directory.** `pat-a-mat serve` (systemd user unit
  or launchd agent via `install-service`) owns the SQLite store
  (`SCHEMA_VERSION` 12, migrated forward), the token file, the owner-only
  secrets file, transcripts, Environments, skills, uploads, exports, logs and
  tmp. Token auth on every `/api/*` request including `/api/health`; loopback
  bind by default; the token is never printed, never in a URL. The first-run
  setup checks Podman (with per-failure remediation), adds the first Provider,
  builds the default Environment and marks itself done; a fresh data directory
  lands on it. `GET /api/setup` is the checklist. A crash is noticed by the
  running marker and raised as one owner notice.
- **Sessions and conversations.** One workflow so far — **one-shot**: a worker
  and a reviewer, legal **Control tools** enforced by the Workflow with a
  `Correction:` result for an illegal move and a nudge for a turn without one;
  three nudges then the Session fails. Every Agent's conversation is an
  append-only JSONL transcript (`<home>/sessions/<id>/agents/<slot>/
  transcript.jsonl`), written through the redactor, resumed across a restart
  with `seq` continuity and torn-tail repair. Pause (a gate before every
  request, so a paused Agent holds no Provider slot), resume, abort,
  **Final approval** (on by default, `autoApproveFinal` to skip), and recovery
  of every unfinished Session on start before the port opens.
- **The layered Sandbox store.** One Sandbox per Session: a bottom **Layer**
  from a source (`empty`, `clone`, `host-path` inside the **Import roots**, an
  uploaded `archive`), then immutable **Layers**; **Overlays** per Agent over
  the stack; **Checkpoints** frozen from an Overlay (a delta Layer, kernel
  overlayfs format); fresh **Review views** over a Checkpoint plus persistent
  **Notes** deleted when the reviewed subagent is accepted; **Integration**
  fast-forward-only (`applied` or a **Conflict** listing paths — never a
  content merge); **Cache paths** kept out of the layers; flattening at
  Session completion; `usage()` per Session and per Layer; `export()`,
  `scanGitHazards()` (hardened: no program of the repository runs on the host,
  no read or write outside the view) and `archive()`; `delete` leaves a
  **Tombstone** and `purge` removes the trace, both keeping the usage history.
  FUSE view mounts are unmounted and swept after a crash.
- **Containers.** One rootless Podman Container per Agent while it is active
  (`sleep infinity` + one `podman exec` per tool call), with the Sandbox view,
  scratch, Notes, the read-only skills view, harness helpers (a static `rg`, a
  profile) and the Cache path mounts. An Agent idle for the grace (default 600
  s) has its Container **stopped** (removed) while its mounts survive; it
  restarts lazily on wake with its files intact. Nested rootless Podman is a
  per-Environment flag, off by default.
- **Providers and Provider limits.** pi-ai's catalog (43 Providers, 1693
  models) with a key per Provider, plus custom OpenAI-compatible endpoints with
  typed model ids and discovery against the endpoint. Model metadata and prices
  are editable and persisted; `faux` is a real Provider record with scripted
  turns (`PAT_A_MAT_FAUX_SCRIPT`). A per-Provider concurrency semaphore and
  request-budget window with per-model overrides, adaptive backoff on 429 and
  usage-limit errors, v1's outage retry policy; a waiting Agent shows `queued`;
  a slot is taken after the pause gate and released when the stream settles.
- **Environments.** A Dockerfile kept as a plain file, an agent-facing
  description injected into the system prompt, Cache paths, the nested-Podman
  flag; images tagged by the Dockerfile's content hash and rebuilt on edit or
  on request, with the build log streamed into the page; a built-in `default`
  Environment; harness helpers mounted read-only so an image needs only bash
  and coreutils.
- **Secrets.** Named Secrets in an owner-only file (mode 0600), names are the
  environment variable, granted per Session (a **grant**), injected per exec
  (`podman exec --env NAME`, never in argv, never in the Container's own
  environment), and the literal value redacted from tool output before
  truncation, from transcripts, from logs, from API errors and from emails.
  The API never returns a value, not even masked.
- **Skills.** A library installed from skills.sh or added from a local folder,
  pinned or floating, with a content hash; a Session gets a read-only `/skills`
  view and a listing in its system prompt; a worker may `propose_skill_install`
  which its reviewer approves or rejects.
- **Usage and cost.** One usage record per finalized assistant message that
  reports tokens (keyed by transcript entry id, so a replay never
  double-counts), the price applied at that moment, rollups per Agent, Session,
  Provider and UTC day, `GET /api/usage`, and an `unpriced` count instead of an
  invented number.
- **Disk and retention.** `GET /api/storage` (free space, the guard, the data
  directory's categories, and every Session's Layers and bytes), the **disk
  guard** (below the threshold: pause every non-terminal Session, notify the
  owner, refuse new launches with `409 disk_guard_active`; recovery resumes
  nothing), `archive`/`delete`/`purge` with the git hazard warning first, and
  the needs-you inbox.
- **Notifications.** Notification records with the delivery outcome and the
  reason, the needs-you inbox (items derived from live state), email over SMTP
  (nodemailer, lazily imported; the Gmail preset; the app password as the
  Secret `SMTP_PASSWORD`; a `jsonl:` fake for the tests), browser
  notifications, and owner notices for the disk guard and a crash.
- **The Dashboard.** Three levels — the factory overview, the Session page
  (task tree, Plans, reviews, usage, disk per Layer, retention), the Agent
  transcript (windowed with TanStack Virtual, pages loaded by cursor, partial
  tokens streamed live) — plus Inbox, Usage, Providers, Secrets, Environments,
  Skills, Settings and the setup flow. One WebSocket per unlocked page with a
  subscription per view (four views, ADR-0006), the token in the first frame,
  no polling anywhere. A 20 000-entry transcript renders in ~110 ms and stays
  windowed.
- **The CLI.** `serve`, `launch`, `ls`, `pause`, `resume`, `abort`, `message`,
  `export`, `install-service`, `help`; every client command is a thin REST
  client of the same API; `--json` prints exactly one JSON document; exit codes
  0/1/2; the token comes from `PAT_A_MAT_TOKEN` or `<data dir>/token` and there
  is deliberately no `--token` option.
- **The review tooling R1 added.** `scripts/v2/check-glossary.sh` (and its
  test) for the glossary's vocabulary, `docs/v2/smoke-test.md` and
  `scripts/v2/smoke-run.mjs` for the manual smoke run.

#### Known gaps (deliberately not in M1)

- **Only one Workflow.** Agent definitions, Slots, Tiers, planned one-shot,
  multi-task, parallel Subagents, tree limits and the token budget are tickets
  18–22; a Session's prompts are still the one-shot Workflow's own text.
- **No GitHub, no Git identity, no Projects** (tickets 30–34): no credential
  for a private clone, no PR links, nothing raises `pr_ready`, no `watch`, no
  `@mention`.
- **No compaction** (tickets 26–29): an Agent's context grows until the
  Provider's limit; v1's truncation heuristics, which the SPEC lists as a piece
  to port, are not in v2 yet.
- **No background jobs, no `wait`, no parallel tool calls** (tickets 23–25):
  tool calls in a turn run one at a time.
- **Per-Slot anything**: Secrets grants, skills and the Environment are
  Session-wide; a Subagent will inherit them (tickets 18/30).
- **Disk housekeeping**: uploaded archives and exports are never pruned
  automatically, Environment images are never removed, and `GET /api/storage`
  does not measure Podman's storage (documented in api.md → "Deliberately not
  here yet").
- **macOS**: the overlay mechanism has a documented check script
  (`scripts/v2/check-macos-overlay.sh`) that has not been run on a Mac; the
  Sandbox store's seam-2 suite is written to run there.
- **`Session.source`** is not recorded, so nothing can say which URL or host
  path a Sandbox came from (ticket 30 adds what it needs).

#### Deviations from the spec (the short version; each ticket's own entry is in "Decisions for human review")

- **Where the overlays live.** Host `fuse-overlayfs` views bound into the
  Container as the primary mechanism, kernel overlayfs inside the Container
  with `CAP_SYS_ADMIN` as the fallback — decided by the ticket 01 prototype
  (ADR-0003's decisions stand, no new ADR). Consequence: a Container that runs
  an Agent's tools on a FUSE view must be uid 0 inside its own user namespace.
- **Checkpoints are kernel-format** (xattrs normalised, whiteouts and opaque
  directories recorded in `store.json`), and a stack is capped below the
  kernel's 500-Layer limit.
- **The disk guard's unit** is GiB (10 × 1024³) for the spec's "10 GB", and
  its threshold is a Setting the Operator can change (0 disables it).
- **The faux Provider is a real Provider record** (`kind: faux`, built in, no
  key), so its limits and prices are edited like any other.
- **Test-only seams on the daemon**: `PAT_A_MAT_FAUX_SCRIPT`,
  `PAT_A_MAT_FAUX_TRACE`, `PAT_A_MAT_MAIL_TRANSPORT`,
  `PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES` (R1) and the injectable
  free-space probe / mail transport / runtime constructor options. A
  production daemon sets none of them.
- **The Dashboard has more pages than the spec lists** (Settings, the setup
  flow, the inbox, usage, providers, secrets, environments, skills) and one
  view more than ADR-0005's list (the `inbox` view, ADR-0006, R1).
- **Environments**: the image tag is the Dockerfile's content hash alone (two
  Environments with the same Dockerfile share one image), the default
  Environment is built on demand at launch, and deleting an Environment keeps
  its image.
- **The inbox is derived, never stored**; a Tombstone keeps usage history
  (usage records have no foreign key to Sessions).
- **Notifications for a Session with no recipients are recorded as
  `skipped`** with the reason rather than failing the Session.

#### Tests, timings and flakiness

- **Suite**: `npm test` = `pretest` (Vite build of the Dashboard) + `node
  --test --test-concurrency=2 --test-global-setup=test/global-setup.ts
  test/*.test.ts`. **347 tests** in 66 files (343 at the end of ticket 17, plus
  4 from R1: the running-marker rule, the disk-guard cap and the two glossary
  checks). `cd v1 && npm test` stays **229**.
- **Final two consecutive green runs on the submitted tree** (recorded below in
  the R1 acceptance demo): 347/347, **153.2 s** and **153.7 s**. Earlier runs of the
  same session, for the record: 163 s (343 tests, load 1.4–2.2), 211 s (347,
  load 2–6), and 299–584 s at load 5–35 in tickets 12–16. `cd v1 && npm test`:
  229 pass in 1.9 s.
- **Flakiness**: the causes found in R1 were the host's free disk space (fixed
  by the test-only disk-guard cap: the suite now runs green with `TMPDIR` on a
  filesystem with 2.6 GiB free), tight poll deadlines under host load (fixed in
  the waits listed under Decisions), one fixed `settle` before a positive
  assertion, and ticket 17's `secrets-redact` millisecond compare. The
  per-test failures that remain at high load are Podman being slow, not
  assertions racing; nothing in the suite is known to be order-dependent, and
  every file runs green on its own.
- **Leftovers**: the suite's global teardown removes what a run created
  (labelled Containers, images that were not in the name-based baseline, stray
  FUSE mounts and temp directories) and fails the run if the real
  `~/.config/systemd/user` or `~/Library/LaunchAgents` changed. Verified after
  every full run in R1: no Containers, no new images, no `/tmp` residue, no
  daemon processes.

#### Revisit list

1. **v1's truncation compaction heuristics** are not ported yet (SPEC:
   "proven v1 pieces are ported on purpose"); pick it up with ticket 26/27.
2. **Unused uploads and accumulated exports** are never pruned automatically
   (ticket 14's decision, documented); an Operator who launches from archives
   often will want a "prune uploads" action.
3. **Environment images are never removed** (`docker rmi` by hand today) and
   `GET /api/storage` does not measure Podman's storage.
4. **The disk guard's threshold default (10 GiB = 10 × 1024³)** and the
   Settings unit wording ("GB") — confirm the Operator-facing unit.
5. **`Session.source` missing**: nothing records where a Sandbox came from;
   ticket 30 should add it (with the clone URL and branch).
6. **macOS**: run `scripts/v2/check-macos-overlay.sh` inside a `podman machine`
   and the seam-2 store suite there; overlays inside the VM are still unproven.
7. **`GET /api/usage` vs the overview's cost**: the overview sums only the
   Sessions it lists (a tombstoned Session's cost shows on the Usage page
   only) — decide whether the overview should read `/api/usage`.
8. **The inbox view is a protocol addition** (ADR-0006): if the human prefers
   the ticket-15 broadcast back, it is a two-line change in
   `EventConnection.#matches` plus the tests.
9. **The test-only environment knobs** (`PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES`
   is the newest): they are documented, but a reader of the daemon code will
   meet them; consider grouping them behind one `PAT_A_MAT_TEST_*` guard if a
   fourth appears.
10. **Tickets 12–16's acceptance demos are recorded as prose** rather than as
    one re-runnable script; `scripts/v2/smoke-run.mjs` is the pattern to follow
    if the human wants each acceptance demo scripted.


### M2: the workflow model (tickets 18–22)

The milestone's acceptance, in one paragraph: a **Session** now runs a
**Workflow** — TypeScript code in the bundle with **Slots** filled by **Agent
definitions**, **Control tools** and a state machine on one generic engine —
and three ship: **one-shot**, **planned one-shot** (a **Plan** of tasks with
acceptance criteria, approved amendments and per-task **Checkpoints**) and
**multi-task** (an orchestrator that proposes **Subagents**, one at a time or
**parallel** in one proposal, integrated fast-forward in proposal order with
`.gitignore`/Cache path exclusions, a **Conflict** reported with both versions
and resolved by the bundled integration worker). **Tiers** and Workflow
options adjust a child's bindings, and the Session's tree limits and **token
budget** are enforced. The one **Dashboard** shows the Plan, the Subagent
tree and the limits/budget; the faux Provider scripts every flow; no real
LLM, no GitHub.

#### What works

- **Workflows as code, one authoring API.** `src/workflows/index.ts` exports
  the whole authoring surface (definition/state types and contexts,
  `WorkflowHost`, the engine and its helpers, `stringParam`/`stringListParam`,
  `ControlToolSpec`/`Handoff`). A state's id is the Session status it writes
  (a new state id is a new `SessionStatus`), the terminal state a Session
  completes in is called `completed`, openings carry an `OpeningPurpose`, and
  `validateWorkflowDefinition` refuses authoring mistakes when the registry is
  built: an unknown Slot, a legal tool of the wrong Role, a tool listed twice,
  a tool shared by two states of one Slot, an `overlayWhen` naming an
  undeclared option, no `completed` terminal state, or a `WorkflowName`/built-in
  disagreement. `GET /api/workflows` lists the built-ins with Slots, default
  bindings and options; `FactoryOptions.workflows` registers a test Workflow;
  the CLI's `--workflow` reads the schema union.
- **Agent definitions and Slots.** Markdown files under
  `<home>/agent-definitions/` with frontmatter (name, role, skills,
  allowedTools, model, environment) and a body that is the system prompt; five
  bundled (`worker`, `reviewer`, `orchestrator`, `planner`,
  `integration-worker`) seeded when missing, editable, reset-able, never
  deletable (`409 bundled_definition`); a malformed file is reported as a
  problem, never a crash. A launch binds every Slot to a definition of the
  Slot's Role (`bindings: { <slot>: { definition, model?, environment?,
  skills? } }`, the Workflow's `defaultBindings` as fallback), with the
  documented field-by-field precedence; every refusal (`missing_slot_binding`,
  `unknown_agent_definition`, `invalid_agent_definition`, `role_mismatch`,
  unknown Slot, unknown skill/Environment, unusable model) happens before any
  Session, Sandbox or Agent exists. `allowedTools` filters only the generic
  tools; the Workflow's control tools are always bound. The prompt (body +
  `## Environment` + `## Skills`) is recorded as transcript entry 1; `#/agents`
  edits definitions.
- **The one-shot Workflow** on the engine (ported from ticket 03's runner),
  with the skill-proposal flow (`propose_skill_install` → reviewer decision →
  `host.installSkill`), 25 review rounds, `autoApproveFinal` and the
  Final-approval gate.
- **The planned one-shot and the Plan model.** Eleven control tools; the Plan
  is built in chunks (`begin_plan`, `add_plan_tasks`, `submit_plan`), reviewed
  (`approve_plan`, `request_plan_changes`), carried out task by task
  (`complete_task` → a keyed Checkpoint → a fresh Review view → `approve_task`
  or `request_task_changes`) and amended (`propose_plan_amendment` →
  `approve_amendment`/`reject_amendment`, the version goes up). Every refusal
  is the state's `validate` → a `Correction:` and changes nothing (no Plan
  write, no Checkpoint, no reviewer round). `Session.plan` is saved live with
  `host.savePlan`, survives a restart and is shown by `PlanView` with a status
  per task. There is no `submit_result`: the last approved task's completion
  is the accepted result.
- **Multi-task, Subagents, Tiers and parallel Integration.** `propose_subagent`
  takes one child (`{ workflow, brief, tier? }`) or a batch (`{ subagents: [
  … ] }`, at most 8); `parseSubagentProposals` is the single parser;
  `host.validateSubagentProposal` (through `validateSubagentProposals`) checks
  the Workflow, brief, Tier, bindings and tree limits; a child is a `runWorkflow`
  of its own with its own Agents (`<subagentId>.<slot>` ids, transcripts,
  Containers, usage), Overlays, Notes and reviewer, with a deterministic id
  from the parent id and the recipe's key (`sa-1`, `sa-1-1`) so a crash replays
  to the same ids, rows, transcripts and Checkpoint keys. A batch runs in
  parallel (`Promise.allSettled`) and its Integrations are applied at batch end
  in **proposal order**, whatever order the children finish in. Integration
  excludes Cache paths and `.gitignore`-matched paths (a pure matcher, no `git`
  on Sandbox content), dropping excluded changes from both the Conflict check
  and the Layer. A child's Conflict is not fatal: nothing of that Checkpoint is
  applied, the record says `integration: "conflict"` with the paths, and the
  orchestrator is handed the Conflict report with both versions; the implicit
  Tier `integration` binds the bundled `integration-worker` (optionally
  overridden at launch) to resolve it. `orchestratorWrites` gives the
  read-only orchestrator its own Overlay, checkpointed and integrated when the
  Session's reviewer accepts (a Conflict there fails the root Session). A
  failed child is reported, not fatal; aborting the Session marks non-terminal
  children `aborted`; close/crash resumes them; a completed Subagent whose
  Checkpoint was not yet integrated is replayed to apply it. Nested Agents have
  their own transcript pages; `SubagentTree` shows the tree live.
- **Tree limits and the token budget.** `SessionLimits` (maxDepth,
  maxConcurrentActiveAgents, maxTotalSpawned, maxReviewRejections; `null` is
  unlimited, defaults 6 / 16 / null / null, validated bounds, fixed at launch),
  counted per Workflow run and per proposal batch; a refusal at spawn is a
  `Correction:` from the Workflow's `validate`, with a `400 limit_exceeded`
  second line in `#runSubagents`. The review-rejection cap is enforced by the
  engine: the Session's own run is blocked for the Operator (`pauseReason
  "review_limit"`, inbox item, `session_blocked` notification, resume carries
  on and the next rejection blocks again); a Subagent's run fails with the
  message and its parent is told; a replay does not re-block; the built-ins'
  own round guards defer to a Session that sets a limit. The token budget is
  checked in `Factory.recordUsage` after every new usage record (so compaction's
  auxiliary calls in 26–29 count with a durable request key): at the cap the
  Session pauses with `pauseReason "token_budget"` (one notification to its
  recipients, idempotent, every Agent and child parks at the gate), raising the
  budget above the used total clears the block and continues (`resume()` refuses
  a budget block, `409`). `PUT /api/sessions/{id}/budget`; the Session page
  shows limits, budget, tokens used and the blocked reason with a raise
  control; the launch form takes limits and a budget.
- **API, Dashboard, CLI and schema.** `Session` gained `bindings`, `tiers`,
  `subagents`, `options`, `plan`, `limits`, `tokenBudget`; `SessionStatus`
  gained `worker_planning`, `reviewer_plan_review`, `worker_task`,
  `reviewer_task_review`, `reviewer_amendment_review`, `orchestrator_working`;
  `TranscriptPurpose` gained `plan`, `plan-review`, `task-review`,
  `amendment-review`, `subagent-result`; schema version 17 (migrations 13–17).
  `docs/v2/api.md` documents every route, record and refusal; the CLI gains
  `--workflow` (and prints the new fields with `--json`); the Dashboard adds
  `#/agents`, the Plan section, the Subagent tree, the limits/budget section
  and the nested Agent transcript pages, all live over the existing WebSocket
  (no polling).
- **The faux Provider** serves several Agents: script keys `agents[
  "<agentId>"]` first, then `agents["<slot>"]`, per-Agent `consumed`, `delayMs`
  and scripted usage, and the script file is re-read at every launch.

#### Known gaps (deliberately deferred to later tickets)

- **Parallel tool calls** (ticket 23): tool calls in one turn still run one at
  a time.
- **Background Jobs** (ticket 24) and **`wait` / the event bus** (ticket 25):
  no Job runner, no `wait`; `#hasLiveJobs` is still false.
- **Compaction** (tickets 26–29): an Agent's context grows to the Provider's
  limit; `Factory.recordUsage({ requestKey: "aux:…" })` is the seam for an
  auxiliary model call to count toward the token budget.
- **GitHub, Projects, Git identity, planner Workflow, epic runs and
  `@mention`** (tickets 30–34): none yet. No credential for a private clone,
  no PR links, nothing raises `pr_ready`, no `watch`, no `Binding`; the
  bundled `planner` definition exists but no planner Workflow uses it;
  `Session.source` is still not recorded; `pr_ready` is a notification kind
  with no producer.
- **Per-Slot Secrets grants and per-Slot skills** are still Session-wide (a
  Subagent inherits the Session's grants and its `/skills` view).
- **No UI or CLI for Tiers, Workflow options or limits-at-launch**: `POST
  /api/sessions` accepts `tiers`, `options`, `limits` and `tokenBudget`, and
  `PUT /api/sessions/{id}/budget` raises the budget, but the Dashboard launch
  form has no Tier or option control (it lists Workflows, per-Slot bindings,
  limits and a budget) and the CLI has `--workflow` only, no `--tier`,
  `--options` or `--max-depth`/`--token-budget`.
- **One Plan per Session** (`Session.plan`; a planned Subagent's Plan is
  `Subagent.plan`): a planned Workflow orchestrating multi-task Subagents
  would need a per-task owner or another field.
- **Skills in the planned one-shot**: no `propose_skill_install` flow there
  (the one-shot has it).
- **The budget is checked after a usage record lands**: one response may cross
  the cap before the pause applies (documented); there is no Project-level or
  Factory-wide default budget yet (ticket 30).
- **A read-only Slot that an option turns into a writer gets every generic
  tool** (its Agent definition's `allowedTools` was written for a read-only
  Slot) — documented, the resolved binding records `allowedTools`.
- **macOS** overlay support is unchanged (the check script has still never
  been run on a Mac).

#### Deviations from the spec (short version; each ticket's own entry is in "Decisions for human review", and R2's is above)

- **Workflows are TypeScript code in the bundle**, not data, and not editable
  in the Dashboard (`docs/v2/SPEC.md` → Out of Scope); a Workflow's state ids
  are Session statuses (`SessionStatus`), and the `completed` terminal state
  must be called `completed`.
- **Slots and overlays**: a Slot is `{ id, role, name, overlay, overlayWhen?,
  notes? }` with `overlay` one of `persistent`, `scratch` or `read-only`
  (ticket 20's addition); `overlayWhen` + boolean **Workflow options** (ticket
  21) switch a Slot's overlay; a read-only Slot an option turns into a writer
  gets all generic tools.
- **Tiers** are an array of named partial binding sets (`{ name, bindings }`),
  resolved field by field (child Slot id → Session binding of the same Slot →
  Session binding of the same Role → child Workflow default binding / bundled
  definition named after the Role → definition defaults → Session launch
  model/Environment); the multi-task Workflow ships an implicit `integration`
  Tier; a launch Tier of that name wins.
- **Subagents** are nested Workflow runs in the same Session: deterministic
  ids from the parent and the Workflow's key, nested Agent ids
  `<subagentId>.<slot>`, `Session.subagents` records; abort marks non-terminal
  children `aborted` (a child never ends `aborted` by itself); close/crash
  resumes; a failed child is reported, not fatal; a child's Conflict is
  reported (at the root it fails the Session).
- **Parallel Integration** is applied at batch end in proposal order, with
  exclusions (Cache paths + a pure `.gitignore` matcher; unsupported gitignore
  forms listed in `workflows.md`) dropped from the Conflict check and from the
  Layer; the Conflict report is a file under
  `<home>/sessions/<id>/subagents/<subagentId>/conflict-<checkpointId>.md`
  capped at 5 paths and 1500 characters per side, redacted.
- **Tree limits** default to unlimited (`null`; v1 used `0`), are fixed at
  launch, counted per Workflow run and per proposal batch; the review-rejection
  cap is in the engine (the Session's own run pauses for the Operator under
  `review_limit`; a Subagent's run fails); the token budget pauses the Session
  under `token_budget` and `POST .../resume` refuses a budget block — raising
  the budget clears it.
- **R2** added no capability: it gave the authoring API one entry point and
  uniform effects, named its context types, enforced two documented authoring
  rules, removed six dead exports, fixed one test fixture, and extended the
  smoke run and the guide (see the R2 decision bullet).

#### Tests, timings and flakiness

- **Suite**: `npm test` = `pretest` (Vite build of the Dashboard) + `node
  --test --test-concurrency=2 --test-global-setup=test/global-setup.ts
  test/*.test.ts`. **475 tests** in 89 files (ticket 22 ended at 467; R2 added
  8 in `test/workflow-author-api.test.ts`). `cd v1 && npm test` stays **229**.
- **Runs** (`--test-concurrency=2`, `TMPDIR=/dev/shm/tmp`): ticket 22's last
  runs were 467/467 in 203–212 s at load ~1; R2's baseline before any change
  was 467/467 in **211.4 s** at load 2.1–2.8; after the refactor 475/475 in
  **207.3 s** at load 1.1–2.9; then seven more full green runs on the code as
  it settled — 204.8 s, 207.9 s (its wrapper shell was cut off by the harness
  tool timeout just after it started; the test process itself finished with
  `pass 475, fail 0`), 208.1 s, and on the submitted tree (ff6a1b4) the last
  two consecutive runs: **211.6 s** at load 1.7–2.6 and **206.0 s** at load
  2.4–2.9 (both exit 0). The smoke run passed twice: 31 s and 30 s.
- **Flakiness**: the tests' known failure mode is Podman being slow on a loaded
  shared host (the timing-sensitive files listed under earlier tickets), not
  assertions racing; no test flaked in R2 and no wait, timeout or assertion
  was touched. No test is known to be order-dependent.
- **Leftovers**: the global teardown removes what a run created (labelled
  Containers, images not in the name-based baseline, stray FUSE mounts, temp
  directories) and fails the run if the real `~/.config/systemd/user` or
  `~/Library/LaunchAgents` changed. Verified after every R2 run: no
  Containers, no images, no temp dirs, no daemon processes.

#### Revisit list

1. **`Session.source` still missing** — ticket 30 should record the clone URL
   and branch (or host path) a Sandbox came from.
2. **Tier / Workflow-option / limits UI and CLI** — `POST /api/sessions`
   accepts them; the Dashboard and CLI do not offer them yet (tickets 16/30).
3. **Plans beyond one per Session** — a planned Workflow driving multi-task
   Subagents, or a planner Workflow (32), may want a Plan per scope.
4. **Per-Slot Secrets and skills** — Session-wide today; a later ticket that
   needs a per-Agent grant will have to widen `Session.secrets`/`Session.skills`
   (the bindings array is the natural place).
5. **A static check for a state's opening purpose** — the validator cannot
   compare `opening().purpose` across visits; it stays an authoring rule.
   Consider a runtime assertion in `#runPhase`'s recovery match if a real
   Workflow ever breaks it.
6. **`savePlan` asynchronous** (R2): decide whether keeping it a Promise like
   every other effect is worth the `await` in every Plan-mutating transition.
7. **The built-ins' message builders** stay exported and are named in
   `workflows.md`'s flow tables; decide whether they are public API or should
   be unexported with the tables inlined.
8. **Token budget is a per-Session value**; a Project default (30) or a
   Factory-wide cap is not designed yet, and one response may overshoot the cap.
9. **The `integration` Tier's worker** is a bundled Agent definition the
   Operator can edit — decide whether the integration worker should be pinned
   against edits.
10. **Earlier revisit items** from M1 (v1's truncation heuristics → compaction
    26–29; uploads/exports/images retention → 14 follow-ups; disk guard unit;
    usage overview vs `/api/usage`; the `inbox` view; the test-only env knobs;
    prose acceptance demos) stand unchanged.

### M3: GitHub integration (tickets 30–33)

The milestone's acceptance, in one paragraph: the Operator registers a
**Git identity** — a GitHub bot user and a fine-grained token stored as a named
**Secret** — and a **Project** (a repository plus the defaults a launch in it
starts from and its **Allowlist**); a **Session** launched in that Project
clones, commits, pushes and opens pull requests as the bot through a git
credential helper that lives only in the environment, and its Agents carry the
bundled `github` skill; an Agent binds itself to a pull request or issue with
**`watch`** (the **Binding**) and is woken by comments, inline review comments,
reviews, CI results and the merge or close through `wait`, with a comment from
someone not on the Allowlist marked **untrusted** (answer it or report it);
the **planner** Workflow turns a goal into GitHub issues labelled `epic` and
`epic/<slug>` with GitHub's native `blocked_by` edges and creates nothing until
its reviewer approves the set; and a `multi-task` Session launched on an
**`epic`** runs one `epic-issue` **Subagent** per issue, one branch (`issue/<n>`
cut from `origin/main`) and one pull request each, starts the independent
issues in parallel, and starts a dependent issue only once its blocker's pull
request is **merged** — and **nothing in pat-a-mat ever merges** (ADR-0004):
the human approves and merges each pull request. R4 reviewed the four tickets
as one system, fixed five seams and the smoke run's race, wrote
`docs/v2/github-setup.md` with a test that checks it against the code, and
corrected the stale M3 paragraphs of `docs/v2/api.md`. Nothing in the suite
contacts GitHub: a loopback fake REST API, a scripted fake `gh` in the test
Environment image, recorded API responses and a fake `EventSource` stand in.

#### What works

- **Git identities (ticket 30).** `GitIdentity` = `id`, `login`, `name`,
  `email`, `host` (`github.com`), `tokenSecret` (`GH_TOKEN`), `hasToken`,
  timestamps. The token is validated like any Secret value (8–8192 characters,
  no control character; `400 invalid_secret`), stored in the owner-only
  `secrets.json` (mode `0600`) under `tokenSecret`, and **never returned** by
  any route; one identity per `tokenSecret` (`409 already_exists`); a Secret
  already stored under that name is adopted. `id` derives from the login; a
  change of login carries a still-default `name`/`email` with it.
  `PUT` rotates the token (the value is read fresh on every use, so a running
  Session picks a rotation up on its next tool exec); `DELETE` deletes the
  identity **and** its Secret. A Session launched with an identity is granted
  the token Secret (its value is on every tool exec and redacted everywhere as
  `[REDACTED:GH_TOKEN]`) and gets, through the environment only
  (`src/github/credential-helper.ts`): `GH_TOKEN`, `GH_HOST` for a non-github
  host, the git credential helper as `GIT_CONFIG_*` (`get` answers
  `username=<login>` + `password=$GH_TOKEN` for the identity's host only;
  `store`/`erase` do nothing), and `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. The
  host-side clone of a `clone` source uses the same helper through ticket 07's
  `SourceOptions.credentials`. **The Environment image must ship `git` and
  `gh`** — the built-in `default` Environment is a bare `debian:stable-slim`;
  the factory supplies the environment, not the binaries.
- **The bundled `github` skill (tickets 30–33).**
  `src/skills/bundled/github/` (`SKILL.md` + `branches.md`,
  `pull-requests.md`, `reviews.md`, `ci.md`, `issues.md`, `watching.md`,
  `issue-sets.md`, `running-an-epic.md`), seeded into the Skill library on
  every start with `source: { kind: "bundled", ref: "pat-a-mat:github" }`,
  refreshed when the bundled files change unless the Operator pinned it, never
  overwriting a skill the Operator installed themselves, and **auto-attached
  only to Sessions with an identity** (`Session.skills`, `/skills/github`, the
  system prompt's `## Skills`). It states the rules **never push to protected
  branches** and **never merge** and gives the `gh` recipes the tests' fake
  `gh` answers.
- **Projects (ticket 30).** `Project` = `id`, `name`, `repo{url,branch}`,
  `environment`, `workflow`, `model`, `bindings`, `skills`, `secrets`,
  `identity`, `recipients`, `allowlist`, `options`, `limits`, `tokenBudget`,
  timestamps. Every record it names is checked when it is written and again at
  launch (`unknown_environment`, `unknown_workflow` as `invalid_request`,
  `unknown_skill`, `unknown_secret`, `unknown_identity`,
  `unknown_agent_definition`, `invalid_agent_definition`, `role_mismatch`,
  `unknown_compaction_strategy`, `invalid_source`, `invalid_recipient`,
  `unsupported_model`, `invalid_request`); a `PUT` keeps fields it leaves out,
  replaces a list wholesale and clears a nullable field with `null`. A launch
  in a Project merges field by field (`docs/v2/api.md` → "Launching in a
  Project: the merge rule of every field"): the launch wins on `model`,
  `workflow`, `environment`, `identity` (and `null` means none even when the
  Project names one); `bindings` per Slot; `skills` and `secrets` are the
  union; `recipients` are replaced; `options` merge by name; `limits` field by
  field; `tokenBudget` is the launch's else the Project's; the `source`
  defaults to a `clone` of the Project's repository. The Session records
  `project` and `identity`; the Tombstone's `project` is filled.
- **Issue-URL prompts (ticket 30).** A prompt that is **wholly** a GitHub
  issue reference (`https://github.com/<o>/<r>/issues/<n>`,
  `github.com/…`, `<o>/<r>#<n>`, or `#<n>` inside a Project whose `repo.url`
  is a GitHub URL) is fetched through the API client with the identity's
  token and becomes `composeIssuePrompt`'s five-line header + the body clipped
  at 20 000 characters. A task that merely mentions an issue is used as
  given. Failures happen before anything exists: `400 issue_identity_required`,
  `400 issue_not_found`, `502 github_api_error`.
- **The GitHub API client (tickets 30–33).** One client
  (`src/github/api.ts`) with an injected base URL (`FactoryOptions.githubApiUrl`
  → `PAT_A_MAT_GITHUB_API_URL` → `https://api.github.com`; no test path falls
  back to the real API), a bearer token per call, a 20 s timeout and the
  rate-limit headers read into `GitHubRateLimit` (`rateLimit()`,
  `GitHubApiError.rateLimit`). Reads only: `getIssue`, `getPull`,
  `listIssues` (label/state filters; pull requests left out),
  `listBlockedBy`, `listNotifications`, `listIssueComments`,
  `listReviewComments`, `listReviews`, `listIssueEvents`, `listCheckRuns`.
  **No method writes to GitHub and none merges** — the planner creates issues
  with `gh` inside its Container (the Factory logs no write request), and a
  merged Binding is only ever set by a `merged` event.
- **The `EventSource` seam and polling (ticket 31).** `EventSource` =
  `start(listener)` / `stop()`; v2's implementation `PollingEventSource` polls
  every 60 s (`POLL_INTERVAL_MS`; not a setting): one `GET /notifications` per
  identity token (with that token's own `since` cursor), then only the
  Bindings whose resource shows activity (or that have never been polled, to
  seed their cursors) are read — a pull request through `getPull`,
  `listIssueEvents`, `listIssueComments`, `listReviewComments`, `listReviews`
  and the head commit's `listCheckRuns`; an issue through `getIssue`,
  `listIssueEvents`, `listIssueComments`. One `GitHubEvent` per new comment
  (`comment:<id>`), inline comment (`review_comment:<id>`), non-PENDING review
  (`review:<id>`), finished CI state (`ci:<sha>:<status>:<conclusion>`), and a
  merge or close (`merged` / `closed` — a merged pull request is **one**
  `merged` event whatever order the timeline lists them in, R4). A 403/429
  that is a rate limit backs off by `retry-after` or until the reset + 1 s
  (else 60 s) and loses nothing; a low remaining budget stretches the interval
  (`adaptiveDelayMs`). The **first cycle of a Binding only seeds its cursors**.
  Tests drive it with recorded responses (`test/fixtures/github/`) and an
  injected clock and sleep; a real daemon takes `FactoryOptions.eventSource` /
  `DaemonOptions.eventSource`, or the **test-only**
  `PAT_A_MAT_EVENT_SOURCE=fake:<path>` (`FileEventSource`, one `GitHubEvent`
  JSON per line); `FakeEventSource` is the in-process fake.
- **`watch` and the Binding (tickets 31 and 33).** `watch { github: "pr" |
  "issue", ref }` is a Control tool with `subscribe: true` and `alwaysLegal:
  true`: legal in every state and Role, alone in its turn, changes no state,
  **does not end the turn**. The `ref` is the whole URL,
  `<owner>/<repo>#<n>` or `#<n>` inside a Project; a URL of the other kind is
  refused by name. The Binding (`bnd_` + 12 hex) records the Session, the
  Agent key (`worker` or `sa-1.worker`), host/owner/repo/kind/number, URL,
  title, state (`open`/`merged`/`closed`), `createdAt`/`updatedAt`/`finishedAt`.
  Two unique keys in the store are the rules: `(host, owner, repo, kind,
  number)` — **at most one Agent per pull request and per issue** across every
  Session (`409 already_bound`); `(sessionId, agent, kind)` — **one Binding
  per kind per Agent** (`409 agent_already_bound`; ticket 33 widened ticket
  31's one-per-Agent so an issue worker holds its issue and its own pull
  request). `POST /api/bindings` binds exactly as `watch` does; `GET
  /api/bindings[?sessionId=]` lists them; the rows cascade with the Session and
  `archive` keeps them. A `merged`/`closed` event sets the state and
  `finishedAt` **first**, then wakes the bound Agent with "your Binding is
  finished, submit your result now"; the Factory never forces a terminal
  status. A **finished Binding ignores every later event** (R4): a merged
  Binding never becomes `closed` and nothing wakes its Agent again.
- **Wakes, the trust rule and the Allowlist (ticket 31).** Every event becomes
  a durable `wait_wakes` row keyed by the Agent and the event's own id (so it
  can never be delivered twice) and a bus event of the kind a `wait` names
  (`github_comment`, `github_review`, `github_ci`, `github_state`); a comment
  arriving mid-turn is delivered at the next turn boundary. The bot's own
  comments and reviews (`actor` = the identity's login) are ignored. The trust
  rule is the Factory's, read from the Session's Project's `allowlist`
  (case-insensitive; **an empty Allowlist trusts nobody**): an allowlisted
  author is a *trusted message* ("act on it as you would on a message from the
  Operator"); anyone else arrives marked `— UNTRUSTED`, fenced `--- begin
  untrusted comment (author: …) ---` … `--- end untrusted comment ---`, with
  the rule that the Agent may only reply to it or report it. Bodies are quoted
  up to 4 000 characters (`MAX_WAKE_BODY_CHARS`) and pass the Secret redactor;
  the same rule is in the system prompt's `## Waiting` section and in the
  bundled skill's `watching.md`. Today the Allowlist decides **only** trust —
  no comment starts a Session (that is ticket 34).
- **`pr_ready`, PR links and the Tombstone (ticket 31).** `kind: "pr_ready"` is
  raised when the `watch` call or a later poll observes the pull request open
  and **not a draft** (dedupe key `pr_ready:<sessionId>:<number>`), is in
  `BROWSER_NOTIFIED_KINDS`, and names the pull request in its message. Every
  Session notification's email gained a **Pull requests** section listing the
  Session's pull request Bindings (`NotificationSubject.prLinks`, at most 20),
  and `deleteSession` writes them to the Tombstone's `prLinks`. A draft that
  later becomes ready is not re-observed on an existing Binding (its `watch`
  answer says so, R4).
- **The planner Workflow (ticket 32).** `planner` (Slot `planner`, Role
  `planner`, **read-only** overlay; Slot `reviewer`, Role `reviewer`,
  `scratch`) walks `planner_planning` (`begin_issue_set`, `add_issues`,
  `submit_issue_set`) → `reviewer_issue_review` (`approve_issue_set`,
  `request_issue_changes`) → `planner_creating` (`issues_created`) →
  `awaiting_final_approval` / `completed`. The **issue set** (`Session.issueSet`
  — version, status `draft`/`in_review`/`changes_requested`/`approved`/
  `created`, epic slug, title, summary, issues with `id`, `title`,
  `description`, `acceptanceCriteria`, `labels`, `dependsOn`, `created.number`)
  is the Workflow's data saved through `host.saveIssueSet` on every change;
  every rule is a state's `validate` (a `Correction:` with no side effect):
  20 issues at most, unique ids, every `dependsOn` an issue of the set, no
  self-dependency or cycle, an approval must name the version that stands,
  `issues_created` must name every issue of the approved set once with a
  positive number. A launch of `planner` needs a Git identity (`400
  identity_required`). **Nothing is created before the reviewer approves**:
  the creation phase's opening message carries the set in dependency order
  (`dependencyOrder`) and the `gh` recipe — `gh repo view`, `gh label create
  --force` for `epic` and `epic/<slug>`, `gh issue create` per issue with the
  epic labels and the body (description, acceptance criteria as a checklist,
  epic), then `gh api …/issues/<blocker> --jq .id` and `gh api …/issues/<n>/
  dependencies/blocked_by -X POST -F issue_id=<blocker id>` for each edge
  (GitHub's **native** blocked-by dependency, the blocker's global issue id
  and not its number). The bundled `planner` definition allows `bash`; an
  Operator whose Data directory predates ticket 32 keeps the older
  `planner.md` until `POST /api/agent-definitions/planner/reset`.
- **Running an epic (ticket 33).** `POST /api/sessions` (or `pat-a-mat launch
  --epic <slug>`) with `workflow: "multi-task"`, a Project whose `repo.url` is
  a GitHub URL, an identity with a token and `epic` (the slug or `epic/<slug>`)
  is refused before anything exists (`400 invalid_request`, `400
  identity_required`, `400 epic_not_found`, `502 github_api_error`)
  otherwise reads the epic's open issues (`listIssues`) and each one's
  `blocked_by` (`listBlockedBy`) into `Session.epic` = `{ slug, label, owner,
  repo, issues[{ number, title, url, author, labels, body, blockedBy,
  externalBlockers, inCycle }] }`. `src/epic/graph.ts` decides once what it
  means: a closed blocker is satisfied (dropped); an open blocker of the epic
  is a dependency; an open blocker outside the epic is an `externalBlocker`;
  an issue in — or waiting on — a cycle is `inCycle`; `epicWaves` and
  `canNeverStart` feed the orchestrator's opening. `start_issues { issues: [n,
  …], wait? }` (at most 8, legal in `orchestrator_working` beside
  `propose_subagent` and `submit_result`, validated by `parseIssueStarts` +
  `host.epic.validateStart` + `validateSubagentProposals`) starts one
  `epic-issue` Subagent per issue, its key the ordinal in proposal order, its
  worker Agent **bound to its issue** through `#bindResource`. Refusals
  (a `Correction:` and nothing created): not an epic Session; not an open
  issue of the epic; the issue already has a Subagent; another Session's Agent
  already holds its issue Binding; `inCycle`; an external blocker; a blocker
  whose pull request is not merged yet — no pull request Binding, `open`, or
  `closed` without a merge. With `wait: false` **each issue is its own
  background batch** (`host.startSubagents([request])` per issue), because a
  batch delivers its outcomes together and an epic must go on the moment one
  blocker's pull request is merged. The child Workflow `epic-issue` (Slots
  `worker` persistent, `reviewer` scratch with Notes) walks `issue_working`
  (`submit_result`, Checkpoint key `issue-submit:<n>`) → `issue_reviewing`
  (`accept_result`, `request_result_changes` as a review rejection) →
  `issue_pull_request` (push the branch, `gh pr create --base main --head
  issue/<n>`, `watch` the pull request, `wait { for: ["github_state"] }`,
  `finish_issue` — refused while the pull request's Binding is `open` or
  missing) → `completed`. It **never integrates** its Checkpoint (parallel
  issue workers would Conflict on the `.git` bookkeeping files; the Checkpoint
  stays an unreferenced Layer until the Session's `flatten`), **never merges**
  and has no skill-proposal round. The wait chain: you merge A's pull request
  → A's worker's Binding finishes and it calls `finish_issue` → A's Subagent
  completes → the orchestrator's `wait { for: ["child_finished"] }` wakes it →
  it starts B → B's worker fetches and cuts `issue/<n>` from the updated
  `origin/main` (proven in the e2e with `git merge-base --is-ancestor`). An
  epic Session can complete with pull requests still open: the waiting
  Subagents stop with it, their records keep the state they were in, and their
  pull requests and Bindings stay open for the human.
- **R4's review (tickets 30–33 together).** Five seam fixes, each with a test
  that fails without it: (1) a finished Binding ignores every later event; (2)
  one `merged` event whatever order a timeline lists `closed`/`merged`; (3)
  the poller's notifications `since` is **per identity token**; (4) an
  `epic-issue` worker whose Binding cannot be made is recorded `failed` with
  the reason and its outcome wakes its parent (before, a background batch's
  rejection skipped `#childFinished` and the orchestrator slept forever); (5)
  `watch`'s draft answer no longer promises an Operator notification nothing
  raises. The smoke run's multi-task wait now polls for completed **and** the
  reported Integration (the old status-only wait was a race, reproduced on
  `b9a72d2`). `docs/v2/github-setup.md` is the human setup guide, with
  `test/github-setup-guide.test.ts` checking it against the daemon,
  `web/src`, the schemas and the API/skill sources. The stale M3 paragraphs of
  `docs/v2/api.md` are corrected, and the glossary check scans the guide.
- **Schema, store, routes, CLI and Dashboard across M3.** `SCHEMA_VERSION`
  **25** (migrations 22 identities + Projects + `sessions.project`/`identity`;
  23 `bindings`; 24 `sessions.issue_set`; 25 `sessions.epic` and
  `bindings_agent(session_id, agent, kind)`). New statuses `planner_planning`,
  `reviewer_issue_review`, `planner_creating`, `issue_working`,
  `issue_reviewing`, `issue_pull_request`; new purposes `issues`,
  `issue-review`, `issue-creation`, `issue-task`, `issue-pull-request` (and the
  opening purposes `task`/`subagent-result`/`subagent-spawned` reused);
  Workflow names `planner` and `epic-issue`. Routes: `/api/git-identities`
  (GET/POST, GET/PUT/DELETE `{id}`), `/api/projects` (same), `/api/bindings`
  (GET/POST). Dashboard: pages `#/identities` (`nav-identities`) and
  `#/projects` (`nav-projects`), the launch form's `launch-project` (+
  `launch-project-note`) and `launch-identity`, the Session page's
  `session-project`, `session-identity` and Issue set section, the Slots
  section's compaction summary, and the setup page's `git-identity` step now
  real (`setup-git-identity-step` with `data-done`, `setup-git-identity-note`,
  `setup-git-identity-link`). CLI: `launch --epic <slug>`; `--workflow
  planner` / `epic-issue` work with no CLI change; `--json` prints `project`,
  `identity`, `issueSet`, `epic` (the `--epic` option exists, but the CLI
  cannot name a Project yet, so an epic is launched through `POST
  /api/sessions` today — see Known gaps).

#### Known gaps (deliberately deferred)

- **No `@mention` commands**: nothing starts a Session from a GitHub comment
  and the Allowlist is not a command gate yet (ticket 34). A mention is a
  comment: untrusted unless its author is on the Allowlist.
- **No webhook `EventSource`, no GitHub App**: polling only (ADR-0004); the
  interface is the seam a webhook source would implement. `GET /notifications`
  is the poller's gate, so the token's Notifications permission is load-bearing
  (documented in the guide, marked *confirm in GitHub's UI*).
- **No draft → ready re-observation**: a draft raises no `pr_ready`, and an
  existing Binding is not re-polled for the flag; a later poll that happens to
  observe it ready does raise `pr_ready`. `watch`'s answer says so.
- **No Dashboard page for Bindings and no `github.*` live event kind**:
  `GET /api/bindings` is the read; a Waiting Agent shows only as `waiting`.
- **No epic field in the Dashboard launch form and no epic panel** on the
  Session page: launch an epic through `POST /api/sessions`; the Session page
  shows its Subagents in the task tree. **The CLI's `--epic` is unreachable
  today**: `pat-a-mat launch` declares `--epic <slug>` but has no `--project`
  or `--identity` flag, and an epic needs a Project (its GitHub repository and
  identity), so the command cannot name what an epic requires and the daemon
  refuses the launch (`invalid_request`). It becomes usable when the CLI gains
  `--project`/`--identity` — until then an epic is launched through `POST
  /api/sessions` (or the Dashboard's launch form once it has an epic field).
- **CLI**: no `--project`, `--identity`, `--max-*`, `--token-budget`,
  `--tier` or `--options` flags (the API and the Dashboard have them).
- **The planner trusts what `gh` did**: `issues_created` reports the numbers
  and the Factory cannot verify what `gh issue create` actually created.
- **An issue set belongs to the Session's own run**: a Subagent running the
  planner keeps its set in its data only (no `Session.issueSet` for a child).
- **A stale bundled `planner.md`**: seeding never overwrites an existing
  definition, so a Data directory created before ticket 32 keeps the planner
  definition without `bash` until `POST /api/agent-definitions/planner/reset`.
- **An epic's issue workers never integrate** (by design): their Checkpoints
  stay unreferenced Layers until the Session's `flatten`, and a Session still
  running when archived loses them with the store.
- **An external blocker is never re-read**: `start_issues` refuses the issue
  for ever in that Session; a new Session reads the graph again. A blocker
  closed without merging refuses the dependent issue by name.
- **One Agent per issue across every Session** (`bindings_resource`): an issue
  an epic run owns cannot be started by another Session either (refused by
  name).
- **The epic e2e seeds its issues in the fake GitHub API** rather than
  following a real planner Session; the planner e2e proves the creation side
  with the fake `gh`. A two-launch e2e (planner then epic) does not exist.
- **Two identities in one Factory**: the poller's per-token cursor is
  unit-tested (R4); no end-to-end test has two identities running Sessions.
  A Session with an identity whose Environment lacks `git`/`gh` is untested
  (the helper is set, nothing runs it); `gh` against a non-github host is only
  asserted at the env level; a Project's `model` on a genuinely configured
  catalog Provider is validated but not run (the suite runs the faux Provider).
- **The token stays readable by the Session's own Agent**: `$GH_TOKEN` is in
  the environment of its tool execs (redacted from the output, but the Agent
  could use it). The guide states this and scopes the token to the Project's
  repositories. A Secret written into the Sandbox stays there (ticket 09's
  documented residual).
- **The token's fine-grained permission names are derived, not verified**:
  every row of the guide's table is anchored to a REST path or `gh` command
  the code makes, but Notifications and the issue-dependencies endpoints are
  marked *confirm in GitHub's UI* — no test in this sandbox can check them.
- **No GitHub-flavoured review approval**: the bot cannot approve its own pull
  request; its reviews are comments or change requests and the human's
  approval is the one that counts. Nothing sets branch protection or labels on
  a repository (the guide is the recommendation).
- **An epic Session's completion** does not wait for the human's merges (the
  orchestrator submits when every issue has a finished Subagent); the waiting
  Subagents stop with the Session and their Bindings stay open. A Session that
  completes while an issue worker waits therefore leaves an issue with a
  Binding and no running worker — a later Session cannot take the issue.

#### Deviations from the spec (short version; each ticket's own entry is in "Decisions for human review")

- **The identity** is a bot user + fine-grained token stored as a named Secret
  (`GH_TOKEN` by default, never returned), plus a `host` field so the
  credential helper answers one host only, and the bot's commit name and
  email. Guarantees the tickets asked for are enforced in code: the token is
  never on an argv or in a config file; credentials reach git and `gh` only
  through the environment (ADR-0013); the Environment image ships the
  binaries.
- **Projects** are broader than ticket 30's list: `model`, `options`, `limits`
  and `tokenBudget` joined the defaults, and a launch in a Project takes a
  `clone` of the repository when it names no source.
- **The Factory reads GitHub and never writes**: the API client has read
  methods only; the planner creates issues, labels and dependency edges with
  `gh` inside its Container (the ticket's "the fake `gh`" path), so the Factory
  cannot verify what was created.
- **The poller** asks the notifications API once per identity and only then
  reads the resources whose repository shows activity; the first cycle of a
  Binding seeds its cursors and emits nothing; 60 s is a constant, not a
  setting; `PAT_A_MAT_EVENT_SOURCE` is a test-only variable with no API or
  setting.
- **A Binding** covers a pull request **and an issue** (the unique resource key
  is `(host, owner, repo, kind, number)`), and an Agent holds one Binding per
  kind (ticket 33 widened ticket 31's one-per-Agent); `merged`/`closed` is a
  wake, never a forced terminal status; the merge is always the human's
  (ADR-0004); `POST /api/bindings` exists beside the `watch` tool.
- **Untrusted comments** are marked, fenced and explained by the Factory in the
  wake text and in the system prompt; the Allowlist is read per event and an
  empty Allowlist trusts nobody. It is not a command gate yet.
- **`pr_ready`** is raised on observation of an open, non-draft pull request
  and is a browser and email notification (no inbox item); `prLinks` are in
  every Session email and in the Tombstone.
- **The planner**: an issue set is one JSON column on the Session; every rule
  is the state's `validate`; the creation order is dependency order; the
  epic's labels are `epic` + `epic/<slug>`; edges are GitHub's native
  `blocked_by` with the blocker's global issue id.
- **An epic run**: `epic` is a validated launch field on `multi-task` only;
  the graph is read at launch into `Session.epic`; `start_issues` is declared
  for every multi-task Session and refused outside an epic; each background
  issue is its own batch; an `epic-issue` Subagent never integrates; the
  branch is cut inside the worker's Container, not by the Factory.
- **R4** changed no decision: five seam fixes (a finished Binding is final; one
  `merged` event either way; per-token cursor; a failed Binding fails its
  Subagent with an outcome; honest draft text), the smoke run's wait, the
  guide and its test, the stale docs and a word boundary in the glossary
  check.

#### Tests, timings and flakiness

- **Suite**: `npm test` = `pretest` (Vite build of the Dashboard) + `node
  --test --test-concurrency=2 --test-global-setup=test/global-setup.ts
  test/*.test.ts`. **761 tests in 135 files** at the end of R4 (ticket 30:
  689, +23; 31: 709, +20; 32: 726, +17; 33: 747, +21; R4: +14 — four seam
  tests, three poller tests, one epic binding-failure test and nine guide
  tests). `cd v1 && npm test` stays **229**.
- **The M3 tickets' own additions**: 30 — `github-unit` (11),
  `git-identities-api` (4), `projects-api` (4), `github-e2e` (2),
  `dashboard-projects` (1), `setup-api` (+1); 31 — `github-polling` (13),
  `github-watch-factory` (6), `github-watch-e2e` (1); 32 —
  `planner-workflow` (13), `planner-factory` (2), `planner-e2e` (1),
  `dashboard-issue-set` (1); 33 — `epic-graph` (6), `epic-issue-workflow` (6),
  `epic-factory` (8), `epic-e2e` (1); R4 — `github-watch-factory` (+1),
  `github-polling` (+3), `epic-factory` (+1), `github-setup-guide` (9).
  Fixture adaptations along the way were additive (SCHEMA_VERSION pins 22–25,
  `sessionOf`'s new nullable fields `project`/`identity`/`issueSet`/`epic`,
  `GET /api/workflows`, the bundled-skill file list, the fake `gh`'s `pr
  create` numbering, the fake `WorkflowHost`s' `epic`/`saveIssueSet`, the
  workflow select and the compaction-threshold padding); no assertion was
  weakened.
- **R4's runs** (`TMPDIR=/dev/shm/tmp`, `--test-concurrency=2`, from an empty
  image store, clean trees): on `f0dc350` **759/759 in 286.7 s (4m48s) at load
  0.45 → 1.52**, and on `31687b2` (docs-only difference) **759/759 in 486.9 s
  (8m07s) at load 2.4–3.7**. No pre-existing load-sensitive test fired in
  either run. After the advisor's follow-up (761 tests, commit `4f5171e`) a
  full run at load 7.8–12.6 took 12m25s and was **759/761**: the two failures
  were the pre-existing load-sensitive `multi-task-e2e` read-only orchestrator
  (`could not write hack.txt: exit code 1` instead of `/Read-only file
  system/`, the documented silent-exec flake) and `provider-limits`' queued
  wait (timed out at 120 s); those two files ran **15/15 green alone in 4m09s
  at load 5.4–9.3**. A fourth full run on the submitted tree `8a8cfd1` (761
  tests, load 2.1–8.0) took 12m32s and was **760/761**: only
  `parallel-subagents-e2e`'s "sa-2's reviewer accepted before sa-1's" failed
  (the documented `delayMs` flake), and that file ran **4/4 green alone in
  2m20s at load 1.8–2.2**. Nothing in R4's code path failed in any run. The M3 tickets' records
  are harsher and stand: the suite ran 274–650 s at load 0.2–5.4 and up to
  1107 s at load 8–17, and the failures were always the
  pre-existing load-sensitive group (`parallel-tools-e2e` spans,
  `parallel-subagents-e2e`, `jobs-e2e`, `provider-limits`, `session-e2e`'s
  240 s wait, `secrets-e2e`, `sandbox-sources-api`, `usage-recovery`,
  `multi-task-conflict`), each green alone at low load; nothing in the M3 code
  path failed in any run.
- **Smoke run**: `node scripts/v2/smoke-run.mjs` exit 0 in 28.7 s at load
  1.3–2.4 on `f0dc350` (three Sessions, the multi-task Conflict and the
  integration worker's Integration reported), clean afterwards. On the pre-R4
  tree `b9a72d2` it exited 1 in 32.5 s with the `sa-3` race.
- **Other checks on the committed tree**: `npm run typecheck` clean;
  `npx tsc --noEmit --noUnusedLocals` clean for both tsconfigs; the export
  reference scan (identifiers exported from `src`/`web/src` that occur only at
  their declaration) finds none; `bash scripts/v2/check-glossary.sh` 361 files
  clean; `podman ps -a` / `podman images` empty, no `pat-a-mat-*` temp
  directories, no daemon left, tree clean.
- **Flakiness**: the M3 tickets recorded host-load flakes only in pre-existing
  files (listed above; the M4 summary's list is the same family). R4 added no
  timing-sensitive test: `test/github-setup-guide.test.ts` spawns one fresh
  daemon (~0.3 s) and otherwise parses files; the poller and watch tests use
  recorded responses and a fake runtime.

#### Revisit list

1. **`@mention` commands (ticket 34)**: the poller only polls Bindings, so a
   mention on an unbound issue needs its own source (notifications subjects or
   a Projects × repo watch); a mention on a bound issue or pull request already
   arrives as a comment wake. The Allowlist becomes the command gate. Route a
   mention on an epic issue to `sa-N.worker` (`getBindingByResource`), and bind
   a new Session with `createBinding` so the unique keys hold.
2. **A draft that becomes ready**: re-observe the draft flag on an existing
   Binding (the poller's `observe` seam) or raise `pr_ready` from a
   `ready_for_review` notification; today `watch`'s answer tells the Agent to
   mark it ready itself.
3. **A webhook `EventSource` / GitHub App**: the seam exists and is untested
   with a second implementation; an App would also give per-installation
   tokens and checks write access. Out of scope for v2 (ADR-0004).
4. **Dashboard surfaces**: an epic field in the launch form, an epic panel on
   the Session page (the graph and which issues are merged — `Session.epic` and
   the Bindings hold it), a Bindings page, and a `github.*` live event kind.
5. **CLI**: `--project` and `--identity` on `launch` (and the `--max-*` /
   `--token-budget` / `--tier` / `--options` flags ticket 16 lists).
6. **Confirm the token's permission names** against a real fine-grained token:
   Notifications and the issue-dependencies endpoints are derived from the
   endpoints only (the guide says *confirm in GitHub's UI*).
7. **A stale `planner.md`** in an older Data directory: decide whether bundled
   definitions should refresh when untouched (the bundled skill already does),
   or whether setup should flag it; today the guide says to reset it.
8. **Two identities in one Factory end to end**: the per-token cursor is fixed
   and unit-tested; an e2e with two identities and two Projects would pin the
   grouping and the token-per-call behaviour.
9. **A two-launch e2e** (a real planner Session creating the epic's issues,
   then a multi-task Session running the epic) instead of seeding the fake API's
   issues.
10. **Trust is textual**: the Factory marks untrusted comments and instructs
    the Agent; there is no enforcement beyond the prompt and no audit of what
    an Agent posted. Revisit if a Session can be granted a narrower token (e.g.
    a read-only identity for planning).
11. **An epic Session's open Bindings**: a completed Session's open Bindings
    keep being polled so their state follows the pull request (no wake). Decide
    whether a finished Session's Bindings should also be detached so the issue
    can be taken by a later Session (today "one Agent per issue" holds until
    the Session row is deleted).
12. **M1, M2 and M4's revisit items** stand (see their summaries above); the M4
    items that touch M3 are the untested `handoff-restart` on a child Slot
    (an epic's issue worker inherits compaction like any child) and the
    advisory cached prefix of `triage-walk` (a planner or issue worker on a
    real Provider would show cache hits).

### M4: tools and context (tickets 23–29)

The milestone's acceptance, in one paragraph: a Session's Agents now run the tool
calls of **one turn in parallel**, start **Background Jobs** that report back at the
next turn boundary and keep their Container alive while they run, **wait** on a
**Factory event bus** (a Job, a human message, a timer, a child Subagent) without
holding a Provider slot or a Container — the idle grace stops the Container and the
wake starts it again with its files intact — and **compact** their context before a
request that is over its **budget** with four **Compaction strategies** chosen
**per Slot** at launch: `truncation` (v1's heuristics, the default),
`threshold-summary`, `triage-walk` and `handoff-restart` (the Agent writes a handoff
note and continues in a fresh context, ADR-0012). Every compaction is logged with
its strategy, its token estimates before and after and its cost; the compaction model
is any configured Provider's model and its usage counts towards the Session's token
budget. R3 reviewed the lot together and added **no feature** beyond the requested
**comparison harness** (offline, deterministic, one table row per strategy): it fixed
the load-sensitive flakes the M4 tickets had recorded, fixed one real Podman silent
exec failure and one misleading idle-stop log, and corrected the docs the review
found stale. No real LLM, no GitHub, no SMTP; the faux Provider scripts every flow.

#### What works

- **Parallel tool calls (ticket 23).** pi-agent-core 1.10.0's own
  `toolExecution: "parallel"` (its "sequential" kept for tests): all calls of one
  assistant message start together (no Factory cap), their results are recorded,
  delivered and shown in **call order** and paired by `toolCallId` whatever order they
  finish in, a failing/throwing/unknown call is one error result beside the others and
  cancels nothing, and the next model request happens in the same `send`/`continue`.
  A **Control tool must be the only call in its turn** (the binder's
  `toolCallsInCurrentTurn() > 1`): beside any other call, or twice, it is refused with
  the same `Correction:` and changes nothing, while the generic calls of that turn
  still run. `ManagedContainer` (and `PodmanContainer`) single-flight the lazy
  Container start; `bash`'s remembered directory is read once when a call starts and
  the last call in call order that names `cwd` is what later turns remember.
- **Background Jobs (ticket 24).** `bash { background: true }` runs the command in a
  detached `podman exec -d` of a small runner in the Agent's Container: output to
  `/scratch/jobs/<id>.log`, pid and exit-status files in the same host bind mount
  (read by the daemon without an exec). `job_status`, `job_output` (tail or numbered
  range, capped reads) and `job_kill` (SIGTERM to the process group, then SIGKILL,
  then a liveness check) manage it. A Job that ends (exit file, or its Container gone
  → `interrupted`) has a **completion message** (`job-completed`, the Job id on the
  entry) delivered **exactly once** at the Agent's next turn boundary the Factory
  controls (after a turn ends without a control tool; in a human turn before the
  Operator's message) — not a nudge, not counted against `MAX_NUDGES`, not at a phase
  opening, not at `awaiting_final_approval`, not while paused. The idle rule
  (`#hasLiveJobs`) never stops a Container with a live Job; graceful `close()` and
  recovery **keep** such a Container and the resumed Agent **adopts** it; a **new**
  Checkpoint freeze still removes it (and interrupts a Job running in it). Jobs are
  redacted like every tool output, carry granted Secrets on their exec, and are
  listed per Agent (`GET /api/sessions/{id}/agents/{slot}/jobs`) and live on the
  agent page (`job.updated`).
- **`wait` and the event bus (ticket 25).** `wait(for: [...], timeout?)` is a Control
  tool legal in every state and Role (`sleep: true`, `alwaysLegal: true`, never
  declared by a Workflow, alone in its turn for free); its tool result is recorded at
  once and the turn ends. The Agent becomes `waiting` (not `working`, holds no
  Provider slot, may lose its Container after the grace), the wait row and the timer
  are durable (`agent_waits` with an absolute `deadline_at`, `wait_wakes` per owed
  wake; a restart re-arms from the deadline). The bus carries `job_completed`,
  `human_message`, `timer` and `child_finished`; the first event wakes the Agent with
  a message that says what happened (`job_completed` with the Job's completion
  message itself, `human_message` with the Operator's message, `wait-wake` otherwise),
  anything already owed is delivered at the boundary before a wait is entered.
  `propose_subagent { wait: false }` starts Subagents in the background and the
  parent waits for `child_finished`; a woken Agent's throw-away view is re-opened.
  Pause parks a wake until resume; abort and a finished Session clear waits and
  wakes; a closing Factory keeps them for the resume and its timers never hold the
  process open. The shared `## Waiting` prompt section tells every Agent to `wait`
  instead of `sleep`.
- **Compaction framework (ticket 26; ADR-0011).** One pure-transform seam,
  `(messages, budget, compactionModel?, options?, context?) → { messages, notes?,
  handoff? }`, run by the Factory **at most once per model request** after the pause
  gate and before `streamSimple`, only when `estimateMessagesTokens` of the request is
  over `promptBudget = contextWindow − min(maxTokens, contextWindow / 4)` (the one
  counting rule, `ceil(JSON length / 4)` per message; the model's metadata, overrides
  winning). A strategy that throws leaves the request uncompacted; a result still over
  budget goes out with `overBudget: true` (no loop). Strategies, options and the
  compaction model are chosen **per Slot** (`bindings.<slot>.compaction`), validated at
  launch (`unknown_compaction_strategy`, `invalid_compaction_option`,
  `compaction_model_required`, `unsupported_model`), persisted resolved, inherited by
  a child Slot by Slot id / Role. Each compaction is a row (`cmp_<session>_<slot>_<seq>`,
  `seq` per Agent) with strategy, request ordinal, tokens before/after, budget,
  overBudget, compaction model, cost and usage key; every compaction-model call is a
  usage record under `aux:compaction:<session>:<slot>:<seq>:<call>` (durable, so a
  replay neither logs nor bills twice, and the token budget counts it).
  `GET /api/compaction-strategies`, `GET /api/sessions/{id}/agents/{slot}/compactions`,
  the `compaction` event kind, the agent page's Compaction panel and the launch form's
  per-Slot strategy/model/option inputs.
- **The four strategies.** `truncation` (v1's six heuristics ported: older tool
  output omitted, the newest turn clipped, long argument strings cut, notes shrunk,
  oldest messages dropped keeping the bootstrap and the last turn, pairing repaired).
  `threshold-summary` (options `thresholdPercent` 1–99 default 80, `oldestPercent`
  1–99 default 50): at ≥ X% of the context window it summarises the oldest whole
  interaction units covering ≥ N% of the history (never the bootstrap, never the
  newest unit) into one `[compaction summary: …]` `user` note with one model call,
  then truncates in-process if still over. `triage-walk` (`windowSize` 1–200 default
  20): the compaction model reads the whole session as one byte-identical cached
  prefix plus a window question; it answers JSON decisions per interaction — `keep`,
  `keep-output` (call skeleton + results), `summarize` (one `[triage note: …]` note)
  or `drop` — malformed answers default to `keep` and are counted; one call per
  window, truncation as a fallback. `handoff-restart` (no options; ADR-0012): the
  Agent writes its own handoff note (the Slot's compaction model, or the Agent's own
  model under the faux key `<slot>:compaction`), and the Factory **replaces the
  Agent's conversation** with bootstrap + note + Session state (`renderHandoffState`)
  + the instruction to continue, appends three transcript entries carrying
  `handoffId`, and replays that fresh context after a restart from the transcript
  alone (`replayedEntries`); nothing of the old history is sent again, while every
  whole-transcript reader (phase inspection, wait/Job lookups, usage dedupe,
  `consumed`) is unchanged. The note writer is resolved at launch (a script without
  `<slot>:compaction` is `400 faux_script_invalid`), its call is not a turn, and its
  usage counts like any compaction-model call.
- **The comparison harness (R3, the goal's one addition).**
  `node scripts/v2/compare-compaction.ts [transcript.jsonl] [--context-window n]
  [--max-tokens n] [--threshold-percent n] [--oldest-percent n] [--window-size n]
  [--json]` replays one recorded transcript through all four **registered** strategies
  (`defaultCompactionRegistry()`, `replayedEntries`, `contextBudgetFor`,
  `estimateMessagesTokens` — no copy), with a deterministic offline compaction model
  (no network, no daemon, no Provider, no keys, no Podman), and prints a header with
  the transcript, budget and resolved options plus one row per strategy (messages and
  tokens before → after, reduction, over budget, model calls) and the strategy's own
  notes. The checked-in fixture `scripts/v2/fixtures/long-transcript.jsonl` (87
  entries, 237 967 bytes) is a deterministic synthetic long one-shot transcript in the
  daemon's format, regenerated by `node scripts/v2/make-transcript-fixture.mjs`; the
  human passes a real transcript path and `--context-window`/`--max-tokens` for their own
  model. Documented in README and `docs/v2/compaction.md`; tested by
  `test/compare-compaction.test.ts` (the table, the JSON, the strategies' own numbers
  against an in-test run, determinism, a custom transcript with a torn tail and the
  options, usage errors).
- **R3's code fixes (three, all load-only failures).** `execFile`/`isSilentFailure`
  in `src/tools/generic.ts`: an idempotent Factory file exec that Podman answered
  with exit 1 and no output at all is retried once (the read-only `write_file` now
  reports the shell's `Read-only file system`); `bash` and non-idempotent execs are
  never retried. `ManagedContainer.removing` in `src/container/managed.ts` read by
  `#stopIdleContainer`: an idle stop that only awaits a Checkpoint's in-flight
  removal no longer logs a stop it did not do. `PodmanContainer.remove` retries a
  failed/timed-out `podman rm` once and logs a persistent failure, so "stopped" is
  not reported while the Container is still in Podman.

#### Known gaps (deliberately deferred)

- **`handoff-restart` paths with no test**: a **child Slot inheriting** the strategy
  (its note writer is `<subagentId>.<slot>:compaction`; the Session's own Slot is the
  tested path); a handoff inside a **planned one-shot** or **multi-task child**; an
  extra `send()` after a handoff (a human message, a future GitHub comment) is an
  ordinary send on the fresh conversation — the wait/wake path after a handoff is
  tested, the human-message path is not. The `handoff-restart` Session state is
  rendered when the compaction runs; its lines are pinned by `test/handoff-state.test.ts`.
- **`triage-walk`'s cached prefix is advisory**: every window call carries a
  byte-identical prefix (and the tests pin that), but nothing verifies that a
  Provider's prompt cache hits, and the faux Provider has no cache — the cost table
  beside a triage-walk compaction is the compaction model's own priced output.
- **One compaction per request, never on its own output**: nothing compacts the fresh
  context of a handoff again within the same request (a second handoff happens at the
  next over-budget request, and replaces the first).
- **Compaction is per Slot at launch only**: no Tier, Agent-definition or
  Session-level compaction setting, no `PUT` to change it after launch, and no CLI
  flags for it (`--json` prints the Session's resolved `bindings[].compaction`).
- **No parallelism cap on a turn's tool calls**: a model that asks for eight calls
  gets eight concurrent `podman exec`s; Provider limits cap model requests, not tool
  calls.
- **Jobs**: a worker's Checkpoint freeze still removes its Container and interrupts a
  Job running in it (a Job that must outlive the submission has to be started in a
  human turn or after the freeze); a Completion message is not delivered at a phase
  opening, at `awaiting_final_approval` or while paused (it stays pending); Job logs
  are not capped at capture (reads are) and `jobs` rows are never pruned (they go with
  the Session); a Job's Container is adoptable across a restart only for a persistent
  Overlay Slot.
- **`wait`**: no GitHub kinds yet (ticket 31 adds them to `WAIT_EVENT_KINDS` and
  `watch`), no UI or CLI control to issue one, and a `wait` is refused inside a human
  turn (no state/legal tools there).
- **Dashboard/CLI of M4**: the agent page shows Jobs and Compaction; the launch form
  takes per-Slot compaction strategy/model/options; there is no Jobs panel on the
  Session page, no compaction edit after launch, and the CLI has no flags for
  compaction, limits, budget or Tiers (`--json` prints the records).
- **Later tickets own**: GitHub identity, Projects, polling, `watch` and `pr_ready`
  (30/31), the planner Workflow (32), running an epic (33), `@mention` commands (34),
  the CLI flags for the M2/M4 launch fields (16), and the final review (R5).

#### Deviations from the spec (short version; each ticket's own entry is in "Decisions for human review")

- **Parallel tool calls** are pi-agent-core's `toolExecution: "parallel"` (no Factory
  executor, no concurrency cap); a Control tool beside another call is refused while
  the other calls run; results always come in call order after the whole turn settles.
- **Background Jobs** are a detached `podman exec -d` of a runner script with the
  log/pid/exit status in files in the Agent's own `/scratch` bind mount; exit detection
  is a 200 ms host stat poll (plus a 5 s `container exists` liveness check); statuses
  are `running`, `exited`, `failed`, `killed`, `interrupted`; a killed Job produces no
  completion message; the completion message is delivered at the next turn boundary the
  Factory controls (not at a phase opening, not at `awaiting_final_approval`, not while
  paused); Job ids are per Agent (`job-1`), the Job tools are bound to every Agent and
  not filtered by `allowedTools`; a Checkpoint freeze interrupts a running Job.
- **`wait`** takes `for` (the four event kinds; ticket 31 adds GitHub's) and a
  `timeout` in ms (1 … 604 800 000, always a wake itself); its tool result is recorded
  at once; it is always legal, never declared by a Workflow, never nudged; a wake is
  delivered at the boundary, before entering a new wait; a `job_completed` wake is the
  Job's completion message; waits/wakes are two durable tables, a paused Session parks
  a wake until resume, a closing Factory keeps them for the resume.
- **Compaction**: a strategy is a pure transform run once per over-budget request
  after the pause gate; the budget is the model's metadata (`contextWindow`,
  `maxTokens`, override winning), `outputReserve = min(maxTokens, window/4)`; the
  count is `ceil(JSON length / 4)` per message; strategies/options/model per Slot at
  launch; compaction-model calls are recorded as usage under deterministic
  `aux:compaction:…` keys and count towards the token budget; the log is the
  `compactions` table with one row per compaction; `handoff-restart` is a **restart**
  (ADR-0012) — the framework replaces the Agent's conversation and replays the fresh
  context from the transcript's last handoff group; the three strategies' option
  specs are whole numbers in declared ranges (`thresholdPercent`/`oldestPercent`
  1–99, `windowSize` 1–200).
- **R3** changed no decision: it fixed one real exec failure (idempotent retry), one
  misleading idle-stop log (`removing`), the load-sensitive tests (see below) and the
  stale docs; it added only the harness, its fixture and the test.

#### Tests, timings and flakiness

- **Suite**: `npm test` = `pretest` (Vite build of the Dashboard) + `node
  --test --test-concurrency=2 --test-global-setup=test/global-setup.ts
  test/*.test.ts`. **666 tests** (657 at the end of ticket 29; R3 added 9:
  `test/tool-exec-retry.test.ts` 5, `test/compare-compaction.test.ts` 2, one
  `ManagedContainer` removal test in `test/parallel-tools.test.ts`, and
  `test/podman-remove-retry.test.ts` 1). `cd v1 && npm test` stays **229**.
- **The flake fixes R3 made, with before/after evidence**:
  - **Grace test** (`test/jobs-e2e.test.ts`): on the pre-R3 code the old whole-log
    assertion failed **5/5** focused runs at load 5.9–32.9 (the daemon log showed the
    idle stop right after `froze Overlay worker into Checkpoint L0002` and before the
    Job); after `ManagedContainer.removing` the **old** assertion passes **3/3** at
    load 5.5–31.4; the new test additionally counts the stops around the Job's window
    and asserts the stop IS logged after the Job ends (both grace tests).
  - **Read-only orchestrator** (`test/multi-task-e2e.test.ts`): the silent Podman exec
    (exit 1, no stdout, no stderr) reproduced **2/8** focused runs under I/O churn
    (load 29–36); the assertion is unchanged and passes with the retry; new unit
    tests cover the retry and its limits (`test/tool-exec-retry.test.ts`, 5) and the
    removal retry (`test/podman-remove-retry.test.ts`, 1, a fake `PAT_A_MAT_PODMAN`).
  - **A new flake the review found**: the paused grace test failed once in a full run
    at load 23 (664/665, 906.6 s): `podman rm` had failed or timed out and its result was ignored,
    so the Agent said `stopped` while Podman still listed the Container. Fixed with
    the `podman rm` retry + log, release-driven grace Jobs and a condition wait for
    the empty container list; the focused files then passed 11/11 in ~50 s, and
    both grace tests are faster (~4–5 s each).
  - **`parallel-subagents-e2e` (second pass, after the advisor's probe)**: the first R3
    fix ("both live and both Containers in one poll") did not fix it — on the submitted
    tree it still failed once in a full run (665/666 at load 2.6–5.2, 240 s timeout) and
    once in 3 focused runs (load 4–5). Root cause: `podman ps` takes 0.1–16 s on a loaded
    host while the two worker Containers existed together for only ~1.5 s. Fixed by
    holding each child worker in a blocking `bash` on `/scratch/release` until the test
    has polled both live Subagents + both worker Containers in one `podman ps`, then
    releasing them (the poll fails fast if the Session ends). Old test, 5 focused runs
    under churn at load 3.9→36.9: 103 s pass, 277 s pass, **360 s timeout**, 143 s pass,
    66 s pass; new test, 5 focused runs at load 4.7–18.2: all pass (25.7 s, 32.8 s,
    139.5 s at an 18.2 spike, 32.2 s, 32.4 s) plus one more on the final file (22.9 s).
  - **Two more flakes found while re-working**: bare "containers empty" assertions that
    could race a lagging `podman ps` (29 converted to `waitForNoContainers` in nine
    files) and the shared `sleep 47` process marker five files matched with a global
    `pgrep` (each file now has its own `sleep 45/44/46/43/42`).
  - **The other listed flakes** (`parallel-tools-e2e` spans and mixed turn,
    `wait-container-e2e` container-id race, `provider-limits` 30 s waits, `recovery`
    waits, `dashboard-lifecycle`/`dashboard-sources`/`dashboard-providers` browser
    timeouts, `session-e2e`, `environments-session`, `multi-task-tiers`, `skills-e2e`
    120 s waits): fixed with the condition-based assertions and the budgets above; the
    full runs below are the evidence (they include the heaviest browser and Podman
    files).
- **Runs** (`--test-concurrency=2`, `TMPDIR=/dev/shm/tmp`, all on this host):
  - run 1 (working tree of `9291ed0`, 664 tests): **664/664**, 272.7 s, load 1.1–4.4
  - run 2 (`5d3864b`, 664 tests): **664/664**, 270.8 s, load 2.2–4.0
  - run A (`c1ebab5`): **666/666**, 260.6 s, load 1.7–8.2
  - run B (`c1ebab5`): **666/666**, 267.0 s, load 2.7–4.1
  - run C (`c1ebab5`): **666/666**, 704.3 s, load 2.7–26.8 (a spike to 26.8 mid-run)
  - (and the run that failed while the fix was being written: `6cf740c`, 664/665 in
    906.6 s at load 4.8–23.1 — the paused grace test, fixed in `c1ebab5`)
  - after the second pass (`582eaf2`, 666 tests, three consecutive full runs):
  - run A: **666/666**, 594.1 s, load 1.5–3.5 (a slow I/O window; one test over 30 s)
  - run B: **666/666**, 268.2 s, load 2.0–2.7
  - run C: **666/666**, 955.6 s, load 2.2–29.1 (a spike to 29 mid-run)
  `cd v1 && npm test`: 229/229 in 1.9 s. `node scripts/v2/smoke-run.mjs`: exit 0 in
  32 s (three Sessions: one-shot, planned one-shot, multi-task with a Conflict;
  cleanup verified: no Containers, images, temp directories or daemons left).
  `npm run typecheck`, `--noUnusedLocals` (both projects), the export scan and
  `bash scripts/v2/check-glossary.sh` (294 files) are clean.
- **Flakiness**: the M4 tickets had recorded nine load-sensitive tests; R3 found and
  fixed their causes (three product fixes, four timing/race assertions, the wait budgets).
  No test was retried and no assertion was weakened. The host stays shared and
  unpredictable: the same suite at load 8–13 takes ~8–10 minutes and at load 2–4 takes
  4.5 minutes, so the recorded load belongs with every timing.

#### Revisit list

1. **`handoff-restart` on a child Slot and in the planned one-shot** has no test (see
   Known gaps); a small Factory test would pin the `<subagentId>.<slot>:compaction`
   note-writer key and the replayed fresh context.
2. **`triage-walk`'s cached prefix** is advisory; if a real Provider is ever wired in,
   check `usage.cacheRead` on the windows (the trace has it).
3. **The harness's default fixture is synthetic**: the human gets real numbers by
   passing a real transcript (`--transcript` + `--context-window`/`--max-tokens`); decide
   whether a real recorded transcript should replace the checked-in fixture.
4. **No concurrency cap on a turn's tool calls** — decide whether a cap belongs beside
   Provider limits.
5. **The compaction model's price** is added to the compaction row and the Session's
   usage; decide whether the Dashboard should show the compaction cost separately from
   the Agent's own requests (it shows both today).
6. **A compaction after a handoff** (the fresh context re-compacted) is not done within
   one request, by ADR-0011's rule; only the next over-budget request compacts again.
7. **The idle-stop log fix (`removing`)** silences the only known mislabelled stop; a
   human reading the daemon log can no longer tell that an idle timer fired during a
   Checkpoint's removal — deliberate, the same removal was logged by the Checkpoint.
8. **Wait budgets are generous now** (240 s condition waits, 120 s daemon start, 60 s
   browser locator waits): a genuinely stuck test takes longer to fail; the budgets are
   deadlines, every wait is still a condition poll.
9. **M1's and M2's revisit items** (v1's truncation heuristics → done in 26;
   uploads/exports/images retention; disk guard unit; usage overview vs `/api/usage`;
   the `inbox` view; test-only env knobs; prose acceptance demos; a Plan per scope;
   per-Slot Secrets/skills; `Session.source`; Tier/options UI and CLI; `savePlan`;
   built-in message builders; token budget as a per-Session value) stand unchanged.

## Final report (R5)

**pat-a-mat v2 is delivered**: one long-running Factory daemon per machine runs
every Agent Session in layered Sandboxes and serves one Dashboard. It was built
in tickets 01–34 and reviewed at every milestone boundary (R1–R4); this final
review (R5) checked the docs and vocabulary against the code, walked the 104
numbered spec stories, and ran both suites from a fresh clone. Everything below is the
five-minute version; each item's full entry is under
[Decisions for human review](#decisions-for-human-review) and
[Milestone summaries](#milestone-summaries).

### What was built

- **One Factory** (`pat-a-mat serve`, `src/daemon/`): SQLite store (schema 26),
  token auth on every API request, loopback bind by default with `--host`
  opt-in, first-run setup (Podman check, first Provider, default Environment,
  Git-identity pointer), per-user service install (systemd unit / launchd
  agent), crash notice via a running marker, one WebSocket per Dashboard client
  with four view subscriptions (overview, session, transcript, inbox) and
  cursor-paged transcripts.
- **One Dashboard** (`web/`, React + Vite; 14 pages): the factory overview
  (status, progress, active Agents, cost, disk, disk guard), the Session page
  (task tree, Plan, issue set, reviews, usage, per-Layer disk, retention with
  the git-hazard warning — no transcripts), the agent transcript (windowed,
  paged, live), and Inbox, Usage, Agent definitions, Providers, Secrets,
  Environments, Skills, Projects, Git identities, Settings and setup.
- **Workflows as TypeScript** (`src/workflows/`, generic engine + five
  built-ins): `one-shot`, `planned-one-shot` (a Plan, approved amendments,
  per-task Checkpoints), `multi-task` (read-only orchestrator, parallel
  Subagents, Tiers, an integration worker, the `orchestratorWrites` option),
  `planner` (a goal → GitHub issue set with native `blocked_by` edges) and
  `epic-issue` (one issue → one pull request, bound until merged). Agent
  definitions are Markdown files (five bundled, editable in the Dashboard);
  tree limits and a per-Session token budget pause the Session when crossed.
- **Layered Sandboxes** (`src/sandbox/`): one Sandbox per Session as a stack of
  immutable Layers; a copy-on-write Overlay per Agent; Checkpoints frozen at
  submission; fresh Review views with persistent Notes; fast-forward-only
  Integration that returns Conflicts (never a content merge) and drops Cache
  paths and `.gitignore`d files; flatten; per-Layer usage; export;
  hardened git hazard scan; archive / delete / purge with Tombstones; four
  sources (empty, clone as the identity, host path inside Import roots, archive).
- **Tools and waiting** (`src/tools/`, `src/jobs/`, `src/sessions/`): rootless
  Podman Container per active Agent (idle Containers stopped after a grace and
  restarted with their files), the generic tools with parallel tool calls,
  Background Jobs with an exactly-once completion message, a `wait` control
  tool on a Factory event bus, `watch` + Bindings to GitHub resources,
  per-exec Secret injection with literal redaction, harness helpers, Cache
  paths, nested rootless Podman.
- **Providers, usage, disk, retention, notifications**: the pi-ai catalog (43
  Providers) plus custom OpenAI-compatible endpoints, editable model metadata
  and prices, per-Provider concurrency and request-window limits with
  per-model overrides and adaptive backoff, the faux Provider for tests and
  demos; usage records per finalized response with estimated cost rolled up by
  Agent, Session, Provider and UTC day; the disk guard (default 10 GiB),
  `GET /api/storage`; SMTP (Gmail preset, app password as a Secret), browser
  notifications and the derived needs-you inbox.
- **Compaction** (`src/compaction/`, ADR-0011/0012): a pure-transform strategy
  run at most once per over-budget request, chosen per Slot at launch —
  `truncation` (default), `threshold-summary`, `triage-walk`, `handoff-restart`
  (which replaces the Agent's conversation from a handoff note) — with an
  optional compaction model on any Provider, a durable compaction log and a
  comparison harness (`scripts/v2/compare-compaction.ts`).
- **GitHub** (`src/github/`): Git identities (bot user + fine-grained token as
  a named Secret; the credential helper lives in the environment only),
  Projects with defaults, Allowlist, recipients and opt-in `@mention` replies,
  issue-URL prompts, a polling `EventSource`, `watch` / Bindings with the
  untrusted-comment fence, `pr_ready`, the planner Workflow, running an epic,
  `@mention` commands (their own event kind, a durable per-comment claim,
  replies off by default), and the bundled `github` skill. **Nothing in
  pat-a-mat ever merges a pull request.**
- **CLI** (`pat-a-mat serve|launch|ls|pause|resume|abort|message|export|
  install-service|help`, `--json`, exit codes 0/1/2; the token never in argv).
- **Tests and docs**: 789 root tests + 229 frozen v1 tests, all against real
  rootless Podman end to end, the faux Provider, a loopback fake GitHub API, a
  scripted fake `gh` and a fake `EventSource`; **no real LLM, GitHub or SMTP
  call anywhere**. README, `docs/v2/{SPEC,api,workflows,github-setup,
  smoke-test,compaction,sandbox-store,PROGRESS}.md`, 14 ADRs and `GLOSSARY.md`.

### How to run it

```bash
npm install && npm run build && npm test     # 789 tests (TMPDIR on a tmpfs is ~4x faster)
cd v1 && npm install && npm test             # frozen v1: 229 tests
node scripts/v2/smoke-run.mjs                # the manual Dashboard smoke run, ~35 s, cleans up
pat-a-mat serve                              # then open http://127.0.0.1:8787/
```

The fresh-clone check in R5 (a real `git clone --branch v2`, following only the
README) ran **789/789 in 292 s** at load 0.4–1.7 with `TMPDIR` on a tmpfs and
again **789/789 in 19m28s** with the documented default environment, and
**789/789 in 293 s** at load ~1.5 on the final tree (`7cc459f`; the Podman
store empty before and after each); the first, disk-backed run exposed two
test races, which are fixed. Details are in the R5 decisions entry.

### Deviations from the spec (the headline ones)

Each is a deliberate decision recorded per ticket under
[Decisions for human review](#decisions-for-human-review):

1. **Overlays are host `fuse-overlayfs` views** bound into Containers (kernel
   overlayfs inside a Container only as the ticket-01 prototype fallback;
   ADR-0003 stands, the constraints are in `docs/v2/prototypes/01-overlay.md`).
   Checkpoints are kernel-format delta Layers.
2. **Workflows are TypeScript code in the bundle**, never Dashboard data (the
   SPEC's Out of Scope agrees; the Storage line's "custom workflow files" is
   not built). Agent definitions are the editable files.
3. **Compaction runs in the runtime's `streamFn`** (after the pause gate), not
   in pi's `transformContext`; and **`handoff-restart` is a runtime decision**
   (ADR-0012) that replaces the Agent's conversation rather than a pure
   request transform.
4. **A fourth WebSocket view, `inbox`** (ADR-0006), carries notifications and
   owner notices; a **per-kind Binding** (GLOSSARY) allows an Agent one pull
   request and one issue Binding (ticket 33 widened ticket 31's rule).
5. **API-only launch controls today**: Tiers, Workflow options, per-Slot
   compaction and the tree limits are accepted by `POST /api/sessions`; the
   Dashboard launch form offers per-Slot bindings/compaction, limits and the
   budget but no Tier/option control, no `autoApproveFinal` toggle and no
   timeout field; the CLI has none of `--project`, `--identity`, `--tier`,
   `--options`, `--max-*` or `--token-budget` — so `--epic` exists but cannot
   name the Project an epic needs (launch an epic through the API).
6. **Mentions and trust are textual**: the Allowlist decides how a comment is
   framed in the prompt (trusted vs `UNTRUSTED`, reply-or-report only); there
   is no enforcement beyond the prompt. A mention written while the daemon is
   down is not a command (the notification cursors live in memory). Replies
   are opt-in per Project and never posted on non-Project repositories.
7. **Retention and disk**: unused uploads are kept, Environment images are
   never removed and are not measured by `GET /api/storage`, `Session.source`
   is not recorded, the disk guard threshold is GiB (10 × 1024³), the token
   budget can overshoot by one response, and the tree limits default to
   unlimited (`null`, not v1's `0`).
8. **Smaller ones**: only rootless Podman is implemented behind
   `ContainerRuntime` (no Docker backend); `google-ai-ultra` is not offered
   (it needs an app-supplied client); compaction is per Slot at launch only;
   the skill-proposal state exists only in the one-shot Workflow; a planned
   one-shot Session gets no skill review; an epic's issue workers never
   integrate (their Checkpoints stay unreferenced until flatten); a Session
   that completes stops its background Subagents and leaves their Bindings
   open; a finished Binding is final; a draft PR raises no `pr_ready` and is
   not re-observed; CI is Linux-only (no macOS job) and the manual smoke run
   uses the faux Provider, not a real model.

### Open questions for the human

1. **Dashboard/CLI parity for launch fields** (stories 46/48): should Tiers,
   Workflow options, an `autoApproveFinal` toggle and per-Session timeouts
   reach the Dashboard, and should the CLI gain `--project`, `--identity`,
   `--tier`, `--options`, `--max-*`, `--token-budget` (which would also make
   `--epic` usable)? Today they are API-level only.
2. **First-run setup's Git identity step** (story 3) only reports and links to
   `#/identities`; is that enough, or should the wizard create the identity?
3. **Real-model verification**: nothing has ever called a real model, GitHub
   or an SMTP server. The guide's fine-grained token permission names for
   **Notifications** and the issue-**dependencies** endpoints are derived from
   the endpoints only (marked "confirm in GitHub's UI") — please confirm them
   with a real token, and decide whether a manual smoke run with a real model
   should be recorded as a checklist.
4. **macOS**: `scripts/v2/check-macos-overlay.sh` and seam 2 have never been
   run inside a `podman machine`, and CI has no macOS job (the Testing
   Decisions expected one).
5. **One prompt sentence**: `src/sessions/environment-prompt.ts`'s
   `## Waiting` section says "an Agent is bound to one pull request or issue
   at a time"; with per-kind Bindings an epic's issue worker holds an issue
   Binding and a pull-request Binding. R5 left the sentence as written because
   the tuned compaction-threshold fixtures depend on the exact system-prompt
   length — fix the wording (and re-tune the fixtures) only if you want it.
6. **ADRs for two decisions that live elsewhere**: the overlay mount mechanism
   (prototype findings) and the per-kind Binding rule (GLOSSARY + api.md) are
   recorded but have no ADR. Should they be promoted?
7. **Trust by prompt only**: is the textual Allowlist rule enough, or do you
   want an enforced path (for example a read-only identity for planning, or
   an audit of what Agents posted)?
8. **Durability gaps to decide on**: a mention or GitHub notification written
   while the daemon is down is missed after a restart (in-memory cursors);
   should the notification cursor be persisted?
9. **Retention policy**: should unused uploads be pruned, Environment images
   garbage-collected and measured, and should the overview's cost read
   `GET /api/usage` (today it sums the Sessions it lists)?
10. **Project configuration**: one saved default set per Project today; do you
    want several named launch configurations?
11. **Skill proposals in the planned one-shot** (and children): add the
    `reviewer_skill_review` state there or keep it one-shot-only?
12. **Test-suite shape**: the suite is load-sensitive (the documented flaky
    files are listed in the M4 summary; each is green alone at low load); R5
    fixed two real races it exposed. Do you want the remaining timing waits
    converted or budgets shortened so failures surface sooner?

### Recommended next steps

1. **CLI and Dashboard parity** for the launch fields (question 1) — the
   single most-requested missing surface; it also unlocks `launch --epic`.
2. **Verify on macOS** (question 4): run the overlay check and seam 2 inside a
   `podman machine`, then add the macOS CI job.
3. **Verify on real GitHub and with a real model** (question 3): confirm the
   fine-grained token's permission names, follow `docs/v2/github-setup.md`
   with a real bot account and branch protection, and record one real-model
   smoke test as the checklist the Testing Decisions asked for.
4. **Dashboard follow-through**: an epic field and epic panel on the Session
   page, a Bindings page, `github.*` live events, a mention-handling log page,
   a Tiers/options editor in the launch form.
5. **Retention follow-ups**: prune unused uploads, an Environment-image
   garbage collection and storage measurement, and the overview-cost decision
   (question 9).
6. **Harden the remaining residuals**: a durable mention/notification cursor,
   a per-turn tool-call concurrency cap, a budget check before the response
   instead of after, a test for `handoff-restart` inherited by a child Slot
   and for compaction after a handoff within one request.
7. **Housekeeping**: decide ADRs for the overlay mechanism and the per-kind
   Binding (question 6); fix the `## Waiting` sentence with its fixture
   re-tuning (question 5); consider scripting the acceptance demos (R1's
   revisit item) on the pattern of `scripts/v2/smoke-run.mjs`.

### Where the detail is

- per-ticket findings, decisions and gotchas: [Decisions for human
  review](#decisions-for-human-review) and [Notes for later
  tickets](#notes-for-later-tickets);
- the 104-story walk with code and test for each: R5's `SPEC traceability
  (R5)` table under Decisions for human review;
- known gaps and per-milestone revisit lists: [Milestone
  summaries](#milestone-summaries) (M1–M4; M5 is ticket 34 + R5, whose gaps are
  this report's);
- how to run and verify: `README.md`, `docs/v2/smoke-test.md`,
  `docs/v2/github-setup.md`, `docs/v2/api.md`.

