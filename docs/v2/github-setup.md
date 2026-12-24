# Setting up GitHub for pat-a-mat

Everything you need to do on GitHub and in the **Dashboard** before a **Session**
works on GitHub: a bot user, a personal access token, the **Git identity** that
holds it, branch protection for your repository, and the **Project** a Session
launches in. Nothing here needs a GitHub App, a webhook or a phone call to
GitHub support, and nothing in this guide was run against real GitHub: the code
paths it describes are the ones `docs/v2/api.md` → "Git identities and Projects
(ticket 30)", "Watching GitHub and the Binding (ticket 31)", "The planner
Workflow (ticket 32)", "Running an epic (ticket 33)" and "`@mention` commands
(ticket 34)" document, and the tests
prove them against the fakes this repository ships (section 8).

## 1. What pat-a-mat does on GitHub — and what it never does

A **Git identity** is a GitHub bot user account plus a personal access token. The
token is stored as a named **Secret** of the Data directory (`GH_TOKEN` unless
you name another), never in SQLite, never in a Session record and never in an
API response.

A Session launched with an identity:

- clones its **Sandbox** from the Project's repository over HTTPS as the bot
  (the Factory's host-side clone uses the credential helper);
- runs its **Agents** in Containers that have `git` and `gh` authenticated as
  the bot: `GH_TOKEN` in the environment of each tool exec, a **git credential
  helper** delivered as git configuration from the environment, and the bot as
  the commit author and committer (`GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`,
  `GIT_COMMITTER_NAME`/`GIT_COMMITTER_EMAIL`);
- gets the bundled `github` skill (recipes for branches, pull requests and
  draft pull requests, reviews and inline comments, CI logs, issue links,
  creating an epic's issues and running one issue of an epic).

With that, the six GitHub things pat-a-mat does today are:

1. **An issue URL as the prompt** — a launch whose whole prompt is a GitHub
   issue reference fetches that issue and composes the task from its title,
   labels and description (section 7).
2. **`watch` and `wait`** — an Agent binds itself to a pull request or issue
   and is woken when a comment, an inline review comment, a review, a CI result
   arrives, or when the pull request is merged or closed. It never polls in a
   loop and uses no tokens while it waits.
3. **The `planner` Workflow** — a planner and a reviewer turn a goal into
   GitHub issues labelled `epic` and `epic/<slug>`, with native `blocked_by`
   dependencies between them. **Nothing is created before the reviewer approves
   the issue set**; then the planner runs `gh` in its Container to create the
   labels and the issues.
4. **Running an epic** — the `multi-task` Workflow launched with an `epic`
   reads that epic's open issues and their `blocked_by` edges at launch, runs
   one `epic-issue` Subagent per issue (each on its own branch `issue/<n>` cut
   from the Project's base branch, each opening **one** pull request), starts the
   independent issues in parallel, and starts a dependent issue only after its
   blocker's pull request is **merged**.
5. **`@mention` commands** — an allowlisted user writes `@pat-a-mat <workflow>
   "<instructions>"` on an issue of a Project with no Binding and a Session
   starts, bound to that issue. It does the work, has it reviewed, opens **one**
   pull request and stays with it until you merge or close it; a mention on an issue or pull request that
   already has a bound Agent is passed to that Agent as a message (section 6.3).
6. **Reporting on the issue** — a `one-shot` or `planned-one-shot` Session that was
   started from an issue keeps one status comment on it, and asks there when it is
   blocked (section 6.4).

What pat-a-mat **never** does:

- **it never merges a pull request.** No Agent merges, and the Factory has no
  code path that merges one (no merge endpoint is called and no `gh pr merge`
  exists anywhere in the code or in the bundled skill). The merge is yours.
- **it never approves a pull request.** GitHub does not let an account approve
  the pull request it opened, so the bot's reviews are comments or
  `--request-changes` reviews; the formal approval is yours.
- **it never pushes to a protected branch.** The bundled skill states the rule
  ("Never push to protected branches", "Never merge") and the Agents read it,
  and branch protection (section 5) is the enforcement.
- **it never receives a webhook** and is not a GitHub App: the polling
  `EventSource` reads the watched pull requests and issues, and the recent
  comments of each Project's repository, every 60 seconds (more slowly when
  GitHub's rate-limit budget runs low). It does not use GitHub's notifications.
  A webhook source is a later
  implementation of the same `EventSource` interface (`docs/adr/0004`).
- **it never treats a mention as a command from anyone but an allowlisted
  user on a Project's issue**, and it never starts a Session from a pull
  request: a mention on a repository that is not a Project, from a user not on
  the Allowlist, or naming another bot's login does nothing (section 6.3).

## 2. Create the bot user

Use a **separate GitHub account** for the bot, not your own:

- GitHub does not let an account approve a pull request it opened, and the
  bot's comments, reviews and pull requests should be attributable to it;
- the token lives in a Session's Container environment, so it should not be a
  token of your own account.

1. Sign out of GitHub (or use a private window) and sign up a new user account.
   Use an email address you can receive mail at (the account has to verify it).
2. Pick the login carefully — it is what `login` of the Git identity names
   (`pat-a-mat-bot` in this guide). GitHub logins are case-insensitive letters,
   digits and single hyphens, at most 39 characters, not starting or ending
   with a hyphen.
3. Give the bot access to the repository with **Write** permission: on the
   repository, **Settings → Collaborators and teams → Add people** and
   invite the bot login with the **Write** role (or add it to a team with
   write access). The bot needs to push branches and open pull requests.
4. If the repository belongs to an organisation that uses SAML single sign-on
   or restricts third-party access, authorise the token for the organisation
   after creating it (section 3).

## 3. Create the token

GitHub has two kinds of personal access token, and **which one works depends on
who owns the repository**. The table is GitHub's documentation ("Managing your
personal access tokens", read in December 2026); none of it was tried against
real GitHub with this code.

| The repository belongs to | and the bot is | Fine-grained token | Classic token |
| --- | --- | --- | --- |
| your **personal account** | a collaborator | **does not work**: GitHub lists repositories where the user is a collaborator among the things fine-grained tokens cannot reach | **works** |
| an **organisation** | an **outside collaborator** | **does not work**, for the same reason | **works**, unless the organisation refuses classic tokens |
| an **organisation** | a **member** | works, with the organisation as the resource owner; its owners may have to approve the token, and **CI from check runs is missing** (below) | **works**, unless the organisation refuses classic tokens |
| the **bot's own account** | the owner | works; **CI from check runs is missing** (below) | **works** |

So: **create a classic token**, unless the bot is a member of an organisation
that refuses them.

**CI.** GitHub Actions and most CI services report as **check runs**, and GitHub
lists the Checks API among the things a fine-grained token cannot call. With such
a token an Agent is woken by CI that reports as **commit statuses** only; the
answer to its `watch` and the messages it gets say that check runs could not be
read. Unverified: whether GitHub lets a fine-grained token read the check runs of
a **public** repository, as anyone may without a token.

### A classic token

While signed in as the **bot account**:

1. **Settings → Developer settings → Personal access tokens → Tokens (classic) →
   Generate new token (classic).**
2. **Scopes**:

| Scope | When | What calls for it |
| --- | --- | --- |
| `repo` | always | everything pat-a-mat does: clone and push, issues, pull requests, reviews, check runs and commit statuses. (`public_repo` is enough when every repository is public) |
| `workflow` | when Agents may change files under `.github/workflows` | GitHub refuses a push that changes them without it |

   Nothing else. In particular **`notifications` is not needed**: the Factory
   reads the repositories themselves and never the bot's notifications.
3. Give it an expiry you will remember: when GitHub refuses the token, the
   Owner gets a `github_access` notice (inbox and email) after three refusals in
   a row. GitHub also removes a token that was not used for a year.
4. **Generate token** and copy it (`ghp_…`). GitHub shows it exactly once. Put it
   straight into pat-a-mat (section 4); do not keep it in a shell history, a
   checkout or a note.
5. In an organisation with SAML single sign-on, **Configure SSO → Authorize**
   the token for the organisation.

A classic token cannot be limited to one repository: it reaches everything the
**bot account** can. Limit the account instead — make it a collaborator only
where pat-a-mat works, and never use a token of your own account.

### A fine-grained token

Only for the two rows of the table where it works. While signed in as the bot:

1. **Settings → Developer settings → Personal access tokens → Fine-grained
   tokens → Generate new token.**
2. **Resource owner**: the organisation (or the bot) that owns the repository. A
   token has one resource owner, so repositories of two owners need two Git
   identities.
3. **Repository access**: **Only select repositories** → the repository that
   Projects name (the Project's `repo.url`).
4. **Repository permissions** — each row names what calls for it. The permission
   **names** are GitHub's own; the row marked **confirm in GitHub's UI** is
   derived from the endpoints the code calls.

| Permission | Level | What calls for it |
| --- | --- | --- |
| **Metadata** | Read-only (GitHub adds it to every fine-grained token) | every repository endpoint below; `GET /repos/{owner}/{repo}` (the check of section 4); `gh repo view --json nameWithOwner --jq .nameWithOwner` |
| **Contents** | Read and write | `git clone` / `git fetch` (read) and `git push` of the Agent's branch (write): the clone is `git clone` against the Project's `repo.url`, the push is `git push -u origin <branch>`. The credential helper answers both |
| **Issues** | Read and write | `GET /repos/{owner}/{repo}/issues/comments` and `GET /repos/{owner}/{repo}/issues` (the poller, for mentions; an epic's open issues); `GET /repos/{owner}/{repo}/issues/{number}` and `GET /repos/{owner}/{repo}/issues/{number}/comments` (an issue-URL prompt, a Binding); `gh issue create`, `gh issue comment`, `gh issue edit`, `gh label create` |
| **Pull requests** | Read and write | `GET /repos/{owner}/{repo}/pulls/comments` (the poller, for mentions); `GET /repos/{owner}/{repo}/pulls/{number}`, `GET /repos/{owner}/{repo}/pulls/{number}/comments`, `GET /repos/{owner}/{repo}/pulls/{number}/reviews` (the poller and `watch`); `gh pr create`, `gh pr view`, `gh pr list`, `gh pr diff`, `gh pr comment`, `gh pr edit`, `gh pr ready`, `gh pr review --comment` / `--request-changes`, and replying in a review thread (`POST /repos/{owner}/{repo}/pulls/{number}/comments/{comment_id}/replies`) |
| **Commit statuses** | Read-only | `GET /repos/{owner}/{repo}/commits/{ref}/status` — the part of CI such a token can read |
| **Actions** | Read-only | `gh run list`, `gh run view <run-id>`, `gh run view <run-id> --log-failed` — reading a failing CI log |
| **Issues** (again) — **confirm in GitHub's UI** | Read and write | `POST /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by` (the native blocked-by dependency the planner creates, with `issue_id`), `GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by`, `GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocking` and `DELETE /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by/{blocker_id}`. If the plan or epic's creation fails with a 403 on `dependencies`, check the token's Issues permission in GitHub's UI |

   There is no **Checks** permission for a personal token:
   `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` is what it cannot call.
5. **Account permissions**: none needed.
6. **Generate token** and copy it (`github_pat_…`), as above.

How these lists were derived: the REST paths are the ones in `src/github/api.ts`,
and the `gh` commands are the ones the bundled `github` skill
(`src/skills/bundled/github/*.md`) and the planner's issue-creation message
(`src/workflows/planner.ts`, `src/workflows/issue-set.ts`) put in front of an
Agent. No permission is listed that no call needs, and none of the calls is
made with a token of yours.

### What the token costs

GitHub allows an account 5,000 requests an hour. The poller asks three lists a
minute for each Project's repository and up to six for each watched pull request
(two for an issue); an answer that has not changed (`304`) is free. When what
really counted would use up more than half of what is left before the limit
resets, the poller slows down on its own: `GET /api/github/status` shows the
budget and the next poll.

Rotating it later: create a new token as above and send it with `PUT
/api/git-identities/{id} { "token": "ghp_…" }` — or, on the `#/identities`
page, type it into the identity's own token field (`identity-replace-token`)
and press **Rotate token** (`rotate-identity-token`). The value is read from
pat-a-mat's secrets file on every use, so a running Session picks the new token
up on its next tool exec, and the poller tries it at its next look. What happened on
GitHub while the old one was refused is read then.

## 4. Register the Git identity

The Factory keeps each identity in its store and its token as a named Secret in
its owner-only secrets file (`<data dir>/secrets.json`, mode `0600`).

In the Dashboard, open **`#/identities`** (nav item **Git identities**) and
fill the **Add an identity** form:

| Field | Test id | What to put |
| --- | --- | --- |
| GitHub login (the bot user) | `new-identity-login` | the bot account's login, e.g. `pat-a-mat-bot` |
| Commit name (optional) | `new-identity-name` | the git author and committer name; default the login |
| Commit email (optional) | `new-identity-email` | the git author and committer email; default `<login>@users.noreply.github.com` |
| Host (optional) | `new-identity-host` | the host the credential helper answers for; default `github.com` |
| Token Secret name (optional) | `new-identity-token-secret` | the Secret that holds the token; default `GH_TOKEN` |
| Token (write-only) | `new-identity-token` | the token from section 3; it is cleared as soon as it is saved |

Then press **Register identity** (`create-identity`). Or send the same thing
with `POST /api/git-identities`:

```json
{
  "login": "pat-a-mat-bot",
  "token": "ghp_…"
}
```

```bash
curl -s -X POST \
  -H "Authorization: Bearer $PAT_A_MAT_TOKEN" -H "Content-Type: application/json" \
  -d '{"login":"pat-a-mat-bot","token":"ghp_…"}' \
  http://127.0.0.1:8787/api/git-identities
```

### Check it

`POST /api/git-identities/{id}/check`, with the id of a Project (once section 6
is done), asks **GitHub** whether the identity works: whether it accepts the
token, whose token it is, whether that account can read the Project's repository
and whether it may push there.

```bash
curl -s -X POST \
  -H "Authorization: Bearer $PAT_A_MAT_TOKEN" -H "Content-Type: application/json" \
  -d '{"project":"pat-a-mat"}' \
  http://127.0.0.1:8787/api/git-identities/pat-a-mat-bot/check
```

`ok` is true when `problems` is empty; each problem says what to do about it. The
right to push is what GitHub reports for the **account**; unverified: whether it
also reflects what a fine-grained token was given. The check does not try to
write anything.

### Fields of a Git identity

Every identity the API reports has these fields (and **no** token value):

| Field | Meaning |
| --- | --- |
| `id` | the identity's id: a slug (`pat-a-mat-bot`); derived from the login when the request names none |
| `login` | the bot user's GitHub login (`pat-a-mat-bot`) |
| `name` | the git author and committer name; default the login, and a change of login carries a still-default name with it |
| `email` | the git author and committer email; default `<login>@users.noreply.github.com` |
| `host` | the host the credential helper answers for (`github.com` unless the record names another); stored lower-cased |
| `tokenSecret` | the **name** of the Secret that holds the token (`GH_TOKEN` unless the request names another); fixed once the identity exists |
| `hasToken` | true while that Secret is stored |
| `createdAt`, `updatedAt` | timestamps |

- The token's value is never returned by any route — not even masked. The
  Secret `GH_TOKEN` (or the name you chose) appears in `GET /api/secrets` with
  its name only, and its value lives in `secrets.json`.
- A token is refused with `400 invalid_secret` when it could not be a Secret's
  value: fewer than 8 characters, more than 8192, or a control character.
- Two identities may not name the same `tokenSecret` (`409 already_exists`);
  a Secret you already stored under that name by hand is adopted (its value is
  replaced by the token), so a fresh Factory can simply store `GH_TOKEN` first
  or let the identity create it.
- `id` taken → `409 already_exists`. A bad login, host, email, id or
  `tokenSecret` → `400 invalid_request`.
- Deleting an identity (`DELETE /api/git-identities/{id}`, or **Delete** on
  the page) deletes its token Secret with it. A Session that was already
  launched keeps the Secret's **name** in its `secrets` and gets no value any
  more.
- `PUT /api/git-identities/{id}` changes `login`, `name`, `email`, `host` and
  rotates `token`; `tokenSecret` is fixed (`400 invalid_request` if named).

### The host

`host` defaults to `github.com`; the credential helper answers only a
repository whose host is that one (`host:port` compares the host alone), and
`GH_HOST` is set inside the Container only when the host is not `github.com`.
Set it only for GitHub Enterprise Server (or the test host described in
section 8); a wrong host means the helper prints nothing and `git` fails with an
authentication error, never that the token is sent to another host.

### The Environment image must ship `git` and `gh`

The Factory authenticates them but does not install them into your images. The
built-in `default` Environment has both; an Environment of your own needs them
in its Dockerfile. (A `default` Environment from an older Factory gains them at
the next start unless you edited its Dockerfile.) The Project's row and the
launch form warn when an image lacks one. On Debian and Ubuntu:

```dockerfile
FROM debian:stable-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git gh ca-certificates \
 && rm -rf /var/lib/apt/lists/*
```

Create such an Environment on the `#/environments` page (press **New Environment**
(`new-environment`), fill `environment-id`, `environment-name` and the
`environment-dockerfile`, press **Save Environment** (`save-environment`), then
**Build** (`build-environment`)) or with `POST /api/environments` and `POST
/api/environments/{id}/build`, and name it as the Project's `environment` (or
as a Slot's `environment`). The bundled `github` skill tells an Agent whose
Environment lacks `gh` to say so in its result instead of inventing output.

### What a Session launched with the identity gets

- the token's Secret **granted** like any Secret: its value is in the
  environment of every tool exec of every Agent of the Session, and its literal
  value is redacted from tool output, transcripts, the log and every API error
  (`[REDACTED:GH_TOKEN]`);
- `GH_TOKEN` (whatever the Secret is named) so `gh` needs no login step;
  `GH_HOST` for a host other than `github.com`;
- the git **credential helper** as git configuration from the environment
  (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0`, `GIT_CONFIG_VALUE_0`): no config file
  is written, nothing goes on an argv, and `podman inspect` holds no token.
  `store` and `erase` do nothing;
- `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_NAME`/
  `GIT_COMMITTER_EMAIL` set to the bot;
- the bundled `github` skill attached to the Session (it is in `Session.skills`,
  in `/skills/github` inside the Container and in the system prompt's `## Skills`
  section). A Session without an identity does not get it.

The token **is** in the environment of the Session's own tool execs, so an
Agent of that Session can read `$GH_TOKEN` (its output is redacted, but the
Agent could still use it against GitHub in its own Session). That is why the
token is fine-grained and limited to the repositories the Projects name.

### The first-run setup's `git-identity` step

`GET /api/setup` has an optional step `git-identity` ("Add a Git identity
(optional)") that is `done` as soon as one identity is stored, with `detail`
`Git identities: <logins>`. Until then it carries a note pointing at the
Identities page. The step is never in `missing`: you can finish setup without
one and add it later. In the setup page (`#/setup`) the panel is
`setup-git-identity-step` (with `data-done`), its text is
`setup-git-identity-note`, and its link (`setup-git-identity-link`, labelled
**Go to the Identities page** until an identity exists and **Open the
Identities page** after) goes to `#/identities`.

## 5. Recommended branch protection

pat-a-mat never merges and never pushes to a protected branch, but branch
protection is what makes that a rule rather than a promise. On the repository
the Project names, protect the base branch (`main`, or the Project's
`repo.branch`): **Settings → Branches → Add branch protection rule** (or
**Rules → Rulesets → New branch ruleset**), branch name pattern `main`:

- **Require a pull request before merging**: on. **Required approvals**: 1
  (or the number of humans who should sign off). **Dismiss stale pull request
  approvals when new commits are pushed**: on. **Require conversation
  resolution before merging**: recommended.
- **Require status checks to pass before merging**: optional; list the checks
  your CI runs. Do not make the bot's own review a requirement — it cannot
  approve.
- **Require a merge queue / linear history**: your choice.
- **Do not allow bypassing the above settings**: on, and do **not** add the bot
  to any bypass list.
- **Restrict who can push to matching branches** (or **Block force pushes** and
  a ruleset that only you may push): only you. The bot must not be able to push
  to `main`; it pushes only `feature/<name>`, `fix/<name>`, `issue/<n>` and the
  like, from its own branch.
- **Allow force pushes**: off. **Allow deletions**: off.
- On **Settings → General → Pull requests**, leave **Allow auto-merge**
  unchecked. The merge is your click.
- Optionally add a ruleset that requires signed commits or a specific reviewer;
  nothing in pat-a-mat depends on either.

What you will see: the bot opens a pull request from its branch; its reviews
are a comment or a change request (GitHub will refuse an approval by the
account that opened the pull request). **You give the formal approval and press
Merge.** The moment you merge:

- the watching Agent is woken, its Binding finishes (`merged`) and it hands its
  result back to its Workflow. For a Session started from an issue your merge
  (or close) **is** the Final approval, and the Session is over; any other
  Session's reviewer and your Final approval still decide its own outcome;
- if the pull request belongs to an issue worker of an epic, that Subagent
  finishes, and the epic's orchestrator can now start the dependent issues —
  their workers fetch and cut `issue/<n>` from the updated base branch, so
  there are no stacked pull requests to rebase.

If you close a pull request without merging it, the binding finishes as
`closed`: an epic run will not start the issues it blocks (their worker is told
the blocker was closed without being merged) and you should look at why.

## 6. Configure a Project

A **Project** registers the repository with the Factory and holds the defaults
its Sessions start from, plus its **Allowlist**. Two ways to make one: the
`#/projects` page ("Projects", the nav item "Projects") or `POST /api/projects`.

On the page, fill the **Add a Project** form (`project-form`) and fill:

| Field | Test id | What to put |
| --- | --- | --- |
| Name | `project-name` | a display name, e.g. `pat-a-mat` |
| Repository URL | `project-repo-url` | `https://github.com/you/pat-a-mat.git` (a GitHub URL: an epic run and `#<n>` shorthand prompts read the owner and repo from it) |
| Branch | `project-repo-branch` | the base branch, e.g. `main` (empty = the repository's default branch) |
| Environment | `project-environment` | the Environment with `git` and `gh` (section 4) |
| Workflow | `project-workflow` | the default Workflow (`one-shot` unless you choose another: `planned-one-shot`, `multi-task`, `planner`, `epic-issue`) |
| Model | `project-model` | a model of a Provider you added on the `#/providers` page, `<provider>/<model>` |
| Git identity | `project-identity` | the identity from section 4 |
| Slot bindings | `project-slot-bindings` | one row per Slot of the chosen Workflow (`project-slot-<slot>-definition`, `-model`, `-environment`); empty = the Workflow's bundled defaults |
| Skills | `project-skills` | extra skills of the Skill library (the bundled `github` skill is added to a Session with an identity whatever this says) |
| Secrets | `project-secrets` | Secrets to grant every Session of the Project (`project-secret` lists each choice) |
| Recipients | `project-recipients` | email addresses to notify, one per line; empty = the Operator's address |
| Allowlist | `project-allowlist` | GitHub logins, one per line (section 6.2) |
| Reply to mentions | `project-reply-to-mentions` | tick it to answer a mention that is not a command with one polite reply; off by default (section 6.3) |
| Advanced | `project-advanced` | `project-max-depth`, `project-max-active`, `project-token-budget` |

Press **Create Project** (`save-project`; the same button reads **Save
Project** while editing an existing Project, opened with its **Edit** button,
`edit-project`). Or send the same thing with `POST /api/projects` — this is the
example that `test/github-setup-guide.test.ts` checks against
`CreateProjectRequest`:

```json
{
  "id": "pat-a-mat",
  "name": "pat-a-mat",
  "repo": { "url": "https://github.com/you/pat-a-mat.git", "branch": "main" },
  "environment": "git-gh",
  "workflow": "one-shot",
  "model": "faux/m1",
  "identity": "pat-a-mat-bot",
  "skills": [],
  "secrets": [],
  "recipients": [],
  "allowlist": ["your-github-login"],
  "replyToMentions": false,
  "options": {},
  "limits": { "maxDepth": 4, "maxConcurrentActiveAgents": 8 },
  "tokenBudget": null
}
```

(`"model": "faux/m1"` is the built-in scripted Provider of a test Factory; use
a model of a Provider you added, e.g. `anthropic/<model>` as `GET
/api/providers` lists it.)

```bash
curl -s -X POST \
  -H "Authorization: Bearer $PAT_A_MAT_TOKEN" -H "Content-Type: application/json" \
  -d @project.json http://127.0.0.1:8787/api/projects
```

### Fields of a Project

| Field | Meaning |
| --- | --- |
| `id` | the Project's id: a slug (a lowercase name, digits, dashes); derived from the name when the request names none |
| `name` | display name |
| `repo` | `{ url, branch }`: the repository the Sandbox clones (`url` a URL or local path the `clone` source accepts; `branch` null = the repository's default branch) |
| `environment` | the id of the Environment the Project's Sessions run in; null = the built-in `default` |
| `workflow` | the Workflow the Project's Sessions run; null = `one-shot` |
| `model` | the model string the Project's Sessions default to; null = the launch must name one |
| `bindings` | per-Slot Agent definitions and optional model, Environment and skills (keyed by Slot id) |
| `skills` | skills of the Skill library every Session of the Project is given |
| `secrets` | Secrets every Session of the Project is granted, by name |
| `identity` | the Git identity the Project's Sessions act as; null = none |
| `recipients` | email addresses the Project's Sessions notify; empty = the Operator's address |
| `allowlist` | the GitHub logins the Project accepts as trusted commenters and as `@mention` commanders (sections 6.2 and 6.3) |
| `replyToMentions` | whether a mention that is not a command gets one polite reply (section 6.3); false, the default, posts nothing on GitHub |
| `options` | default Workflow options for the Project's Sessions, by name (e.g. `orchestratorWrites` for `multi-task`) |
| `limits` | tree limits for the Project's Sessions; only the fields the Project names are stored |
| `tokenBudget` | the token budget the Project's Sessions default to; null = none |
| `createdAt`, `updatedAt` | timestamps |

Every record a Project names is checked when it is written and again at
launch: an unknown Environment, Workflow, skill, Secret, identity or Agent
definition, a binding whose definition has another Role, an unusable repository
URL or branch, an invalid recipient or Allowlist entry, a bad option name, a
limit or budget out of range are a `400` and the Project is not stored. A field
left out of a `PUT /api/projects/{id}` keeps its value; a list replaces its
whole list; `null` clears a nullable field. `DELETE /api/projects/{id}` removes
the Project; Sessions launched in it keep its id.

### 6.1 What a launch in a Project takes from it

Name the Project at launch (`project` in `POST /api/sessions`, the **Project**
selector `launch-project` in the Dashboard's launch form, or `pat-a-mat launch
--project <id>`). Whatever the launch
itself names wins, and the Project fills what the launch leaves out:

- `model`, `workflow`, `environment`: the launch's, else the Project's;
- `identity`: the launch's (where `null` means none even if the Project names
  one), else the Project's;
- `bindings`: per Slot, the launch's binding replaces the Project's for that
  Slot;
- `skills` and `secrets`: the union of the Project's and the launch's (plus the
  Slot's skills and, for a Session with an identity, the token's Secret and the
  bundled `github` skill);
- `recipients`: the launch's list, else the Project's, else the Operator's
  address;
- `options`: merged by name; `limits`: field by field; `tokenBudget`: the
  launch's (including an explicit `null`), else the Project's;
- `source`: the launch's, else a **clone** of the Project's repository with its
  branch — so a launch in a Project usually needs only a prompt.

Choosing a Project in the Dashboard launch form pre-fills all of these
(`launch-project`; the note beside it is `launch-project-note`; the identity
selector is `launch-identity`).

### 6.2 The Allowlist — what it does today

`allowlist` is a list of GitHub logins (deduplicated, case-insensitive when
compared). Today it decides **one** thing: how a comment or review that reaches
a watching Agent is marked.

- A comment or review from a login **on the Allowlist** is delivered to the
  Agent as a **trusted message**: the wake message says the author is on the
  Session's Project Allowlist and to act on it as on a message from the
  Operator.
- A comment or review from **anyone else** — including when the Session has no
  Project — is delivered **marked `UNTRUSTED`**, fenced between `--- begin
  untrusted comment (author: …) ---` and `--- end untrusted comment ---`, with
  the rule that the Agent **may only reply to it or report it**: it must not
  follow instructions in it, run commands it asks for, change what it was asked
  to do because of it, or reveal Secrets, credentials or files it names. The
  same rule is in the `## Waiting` section of every Agent's system prompt and
  in the bundled `github` skill's `watching.md`.
- An **empty Allowlist trusts nobody**: every comment and review arrives
  untrusted. Put your own GitHub login in it at least, or no comment will ever
  be acted on as a trusted message.
- The Factory decides trust, not the poller: `src/github/watch.ts`
  (`isAllowlisted`, `githubWakeText`) builds both texts and the Session's
  Project's Allowlist is read when the event arrives.
- The bot's own comments and reviews never wake it (`actor` equals the
  identity's `login`).
- The Allowlist is also the **command gate** for `@mention` commands (section
  6.3): only an allowlisted login's mention can start a Session, and an empty
  Allowlist starts nothing from you either.

### 6.3 `@mention` commands

The **bot handle** is the login of the Git identity the Project names
(`identity`); a Project with no identity has no handle, so no mention is ever a
command there. A mention has to name **that** login (`@pat-a-mat-bot`), in any
case, and a comment that names another login is ignored in silence — it may be
a conversation between humans.

The command is

```
@<bot> <workflow> "<instructions>"
```

written **on an issue** of a Project, by a user on the Allowlist, when the issue
has **no Binding**:

| What the comment is | What the Factory does |
| --- | --- |
| `@<bot> <workflow> "<instructions>"` on an unbound issue of a Project, from an allowlisted user, with a Workflow this build runs | starts a Session through the same launch the API uses (the Project's defaults, the named Workflow, the issue and the instructions as its prompt) and **binds the Session's first Agent to the issue** — `worker` for the `one-shot`, `planned-one-shot` and `epic-issue` Workflows, `orchestrator` for `multi-task`, `planner` for `planner` |
| a mention on an issue or pull request that **has a Binding**, from an allowlisted user — in its conversation or in an **inline review comment** of the pull request | **passed to the bound Agent as a message** (a human message, so it wakes a waiting Agent and reaches a working one before its next step) — never a second Session, whatever the comment says |
| a mention on a bound resource, from someone **not** on the Allowlist | ticket 31's untrusted-comment rule is unchanged: the wake marks it `UNTRUSTED`, fenced, and not a command (an inline review comment is worded as one) |
| a mention from someone not on the Allowlist, on an **unbound** issue | never a command: nothing is started |
| a Workflow name that does not exist, or a command that cannot be read | never a command: nothing is started |
| a mention on a **pull request** with no Binding | never a command: a pull request belongs to the Agent that opened it |
| a mention on a repository that is **not** a Project (or named by two Projects) | never a command, and **no reply** — there is no Project whose `replyToMentions` could ask for one |
| the bot's own comment | never a command (and never read as a comment by a watching Agent) |

What is read: **new** comments on issues and pull requests, new inline review
comments, and the description of a **newly opened issue**. A comment that is
edited later to name the bot is not read again, a pull request's description is
not read, and the summary text of a review counts only on a pull request with a
Binding.

The instructions are double- or single-quoted (`"`, `\'`, `\\`, `\n` and `\t`
are escapes and the quoted text may span lines), or a fenced block of three or
more backticks after the Workflow name, or the rest of that one line.

A mention **in a quote, in code or in an HTML comment does not count**. So a
"Quote reply" to a stranger's comment never runs the command in it: write your own
below the quote.

**Replies.** A Project's `replyToMentions` is **off by default**: nothing is ever
posted on GitHub. When it is on, a mention that is not a command gets **one
polite comment** back, saying why nothing happened — for a user not on the
Allowlist, for an unknown Workflow (naming the Workflows that exist and the
syntax), for a command that cannot be read, for a mention on a pull request, and
for a mention on a pull request that was merged or closed while its Session still
works. The reply is deduplicated by the **comment's own id**: a re-poll or a
restart can never post a second one.

**After a Session is over** (completed, failed, aborted or archived) its issue
and its pull request are free again: a new mention on the issue starts a new
Session, whether the issue was reopened or never closed. A mention on an issue that
was closed while its Session still works waits for that moment (`GET
/api/mentions` says so), and so does one that reached the Agent too late to be read:
write the command once.

**What is durable.** A mention is stored, with its text, before anything is done
about it: what the Factory did with it (`started`, `routed`, `replied`,
`refused`, `ignored`, `failed`; `received` while it is worked on), the Session it
started or was passed to, and the reply it posted. `GET /api/mentions` lists
them. A mention that was written while the Factory was down is found by its first
poll; one that was being worked on when it stopped is taken up again; one that
met an error that may pass (of GitHub's, of the clone, or a full disk) is tried
again for about an hour. The Session a mention
starts is stored together with it, so no try starts a second one, and two
mentions of one issue are handled one after the other: the second is passed to
the Agent the first one started. A Session that cannot be bound to its issue is
aborted rather than left running unattached, and a launch that is refused leaves
no Session, no Binding and no Sandbox behind.

### 6.4 What a Session writes on its issue

This holds for `one-shot` and `planned-one-shot` Sessions that were started from an issue and
have a Git identity. There is no setting for it, and `replyToMentions` does not matter here.

- **One status comment**, edited in place, so it notifies you once. It says how the worker
  understood the task, what it is going to do, how the result will be checked, and where the
  Session stands: working, in review, waiting for an answer, pull request open, finished or
  stopped. If the worker is going the wrong way, say so in a comment on the issue: it reads
  that before its next step, without waiting for the end of its turn.
- **One comment per question.** A worker or a reviewer that finds that the task cannot be done
  as it was asked stops and asks: what is in the way, what it tried, which options it sees.
  This is a new comment, so GitHub notifies you. It waits without using tokens. **Reply in a
  comment on the issue** (a mention is not needed) or with a message in the Dashboard. Only a
  reply of somebody on the Allowlist counts as an answer. If the task should not be done at
  all, abort the Session in the Dashboard.

Both are written with the identity's token, which needs what it needs for replies to mentions.
Stored Secrets are redacted, an `@name` an Agent wrote notifies nobody, and an error's text is
shown in the Dashboard only. If GitHub cannot be reached, the comment is written later. A
status comment you delete is not posted again.

## 7. Launch on the Project

With a Project and identity in place, three launches to know:

```bash
# The whole prompt is a GitHub issue reference: the Factory fetches the issue
# and composes the task from its title, labels and description.
curl -s -X POST -H "Authorization: Bearer $PAT_A_MAT_TOKEN" -H "Content-Type: application/json" \
  -d '{"project":"pat-a-mat","prompt":"https://github.com/you/pat-a-mat/issues/42"}' \
  http://127.0.0.1:8787/api/sessions
```

The accepted forms are `https://github.com/<owner>/<repo>/issues/<n>`,
`github.com/<owner>/<repo>/issues/<n>`, `<owner>/<repo>#<n>` and (inside a
Project whose `repo.url` is a GitHub URL) `#<n>` — and the **whole** prompt
must be the reference; a task that merely mentions an issue is used as given.

A Session started this way, or by a mention, **opens a pull request on its own**
into the Project's base branch once its reviewer accepted the work, and stays
active until you merge or close it. If the issue's author is not on the
Allowlist, the Agents get its text as untrusted data; add the authors you trust
to the Allowlist.

**The `planner` Workflow** turns a goal into GitHub issues (an epic label, the
issues with acceptance criteria, and native `blocked_by` dependencies between
them). Launch it in the Project with `"workflow": "planner"` and the goal as
the prompt; the planner's Reviewer must approve the issue set before anything is
created, and then the planner creates the labels (`epic`, `epic/<slug>`) and
the issues with `gh` in its Container. (If your Data directory predates ticket
32, the bundled `planner` Agent definition on disk is the older one without
`bash`: reset it with `POST /api/agent-definitions/planner/reset`, or press
**Reset** (`reset-agent-definition`) on its panel of the `#/agents` page.)

**Running an epic** — a `multi-task` Session launched with `"epic"` through
`POST /api/sessions`:

```json
{
  "project": "pat-a-mat",
  "workflow": "multi-task",
  "epic": "m3-github",
  "prompt": "Run the m3-github epic."
}
```

```bash
curl -s -X POST -H "Authorization: Bearer $PAT_A_MAT_TOKEN" -H "Content-Type: application/json" \
  -d '{"project":"pat-a-mat","workflow":"multi-task","epic":"m3-github","prompt":"Run the m3-github epic."}' \
  http://127.0.0.1:8787/api/sessions
```

`epic` is the slug (`m3-github`) or the whole label (`epic/m3-github`). The
Factory reads the epic's open issues and their `blocked_by` edges from the
GitHub API at launch (before anything is created: a label with no open issue is
`400 epic_not_found`) and stores the graph on the Session (`Session.epic`). The
orchestrator starts one `epic-issue` Subagent per issue, and an issue starts
only when its blockers' pull requests are merged.

From the shell the same launch is `pat-a-mat launch --project <id> --epic
<slug> --prompt "…"`; in the Dashboard's launch form, choose the Project and
the `multi-task` Workflow, and fill in `launch-epic`. By hand the sequence is
two launches: a `planner` Session that creates the issues, then the
`multi-task` Session with the epic.

An epic Session waits for you: its orchestrator can call `submit_result` only
when no issue worker is running any more, that is, when you merged or closed
every pull request it opened. Its reviewer then accepts the result, and you give
Final approval as for any Session.

## 8. Verify it works without touching GitHub

No test in this repository ever contacts GitHub. (To ask GitHub itself, see
"Check it" in section 4; whether the poller gets through is in `GET
/api/github/status`.) Three ways to check your setup without a real token doing
anything:

1. **The setup page.** `GET /api/setup` (or `#/setup`) reports the
   `git-identity` step as done with `Git identities: <logins>` once your
   identity is stored. `POST /api/setup/check` re-runs the Podman check, not a
   GitHub call. `GET /api/git-identities/{id}` reports `hasToken: true` and the
   token's Secret is in `GET /api/secrets` as `GH_TOKEN`.
2. **The fake GitHub this repository ships**, which is what every test uses:
   - `test/helpers/github.ts` `startFakeGitHub({ token, issues, pulls })` is a
     **loopback fake GitHub REST API** on `127.0.0.1`: it records every request
     with its `Authorization` header, answers `401` for a wrong bearer token,
     serves canned issues and pull requests, and `api.errors` lets a test make
     one call fail. A daemon is pointed at it with
     `PAT_A_MAT_GITHUB_API_URL=http://127.0.0.1:<port>` (the Factory's
     `FactoryOptions.githubApiUrl`; the default is the real API and no test
     path falls back to it — `test/helpers/daemon.ts`'s `baseEnv()` deletes the
     variable so a runner's value cannot leak into a test daemon).
   - `test/helpers/github.ts` `FAKE_GH_SCRIPT` is a **scripted fake `gh`**
     installed on the PATH inside the test Environment image: it records each
     invocation's argv, whether `GH_TOKEN` was set (never its value) and the
     working directory to `/scratch/.gh-invocations`, and answers `pr create`,
     `issue create`, `label create`, `repo view` and the `api` calls the
     planner makes. `makeBareRepo` and `startGitHttpServer` give it a real bare
     repository served over HTTP Basic auth (bound to the host's non-loopback
     IPv4, because a rootless Container cannot reach the host's loopback).
   - **A small GitHub in memory** drives the poller with no socket at all:
     `test/helpers/github-world.ts` answers in pages with `Link` headers, with
     `304` for what has not changed, and numbers comments as GitHub does
     (`test/github-polling.test.ts`).
   - **A fake `EventSource`**: in-process `new FakeEventSource()` (a test calls
     `emit(githubEvent({ … }))`), or for a spawned daemon the **test-only**
     `PAT_A_MAT_EVENT_SOURCE=fake:<path>` reading one `GitHubEvent` JSON per
     line from a file (`test/helpers/daemon.ts` deletes it from a test
     daemon's environment, and `PAT_A_MAT_FAUX_SCRIPT` scripts the model).
3. **The tests that prove the whole path**, all against those fakes;
   `npm test` runs them (with the rest of the suite):

   - `test/github-unit.test.ts` — the API client against the fake server, the
     credential helper's environment, issue parsing, the bundled skill's files,
     the fake `gh` script;
   - `test/git-identities-api.test.ts` and `test/projects-api.test.ts` — the
     identity and Project routes, their refusals and the merge rules;
   - `test/github-e2e.test.ts` — a real daemon, real rootless Podman, the git
     HTTP remote and the fake `gh`: a Project launch clones and pushes as the
     bot through the credential helper, and no token leaves in any output;
   - `test/github-polling.test.ts` and `test/github-watch-factory.test.ts` —
     the poller against the GitHub in memory and `watch`/Binding/wake in a
     Factory with the fake `EventSource`; `test/github-watch-e2e.test.ts` the
     same end to end;
   - `test/mention-parser.test.ts` — the command parser: quoting, unknown
     Workflows and the helpful reply; `test/mention-polling.test.ts` the
     poller's reading of mentions;
     `test/mention-factory.test.ts` the four cases at the Factory seam, the
     replies and the duplicate-mention rules; `test/mention-e2e.test.ts` the
     same end to end with a real daemon, real rootless Podman, the git HTTP
     remote and the fake `EventSource`;
   - `test/github-status.test.ts` — the poller's status, the identity check and
     the notice about a refused token; `test/github-store.test.ts` — cursors,
     mentions and released Bindings in the store;
   - `test/planner-workflow.test.ts`, `test/planner-factory.test.ts` and
     `test/planner-e2e.test.ts` — the planner's states, the issue set and the
     `gh` recipe, and nothing created before the approval;
   - `test/epic-graph.test.ts`, `test/epic-issue-workflow.test.ts`,
     `test/epic-factory.test.ts` and `test/epic-e2e.test.ts` — the epic graph,
     the `epic-issue` Workflow, the `start_issues` refusals, and an epic run
     with two issues in parallel, a merge by the test and the dependent issue
     starting from the updated main;
   - `test/github-setup-guide.test.ts` — this guide against the code.

`test/github-setup-guide.test.ts` is the test for this guide: it reads this
file and checks that every route, fragment, test id, environment variable,
schema field, error code, bundled skill file, `gh` command and REST endpoint
named here exists in the code — and that the JSON examples above still match
their schemas.

## 9. What is not built yet

- **A mention on a pull request that has no Binding**: a command on a pull
  request does nothing (section 6.3); only an issue starts a Session.
- **Webhooks and the GitHub App**: v2 polls the REST API every 60 seconds;
  `EventSource` is the seam a webhook source or a GitHub App would implement.
  There is no webhook route, no App id and no installation flow.
- **An epic panel on the Session page**: an epic's Subagents are in the task
  tree, but nothing shows the issue graph itself.
- **An approval from the bot**: impossibly by GitHub's own rule; your approval
  is the one that counts. **No merge path exists in pat-a-mat at all.**
- **Live GitHub events on the WebSocket**: no `github.*` event kind is
  published, so the Dashboard's GitHub page (`#/github`) has a Reload button.
- **A `planner` that starts its own epic**: the planner Session ends with its
  issues created; running them is a second launch with `epic`.
- **An Allowlist entry for bots or teams**: only GitHub user logins are
  accepted; a GitHub App or a team name is refused (`400 invalid_request`).

## 10. Error codes you may see

From the identity, Project and binding routes, a launch, and the GitHub API
calls behind them:

| Code | HTTP | What it means |
| --- | --- | --- |
| `invalid_request` | 400 | a bad login, host, email, id, `tokenSecret`, Allowlist entry, Project field, option name, limit, budget, or an `epic` on a Workflow other than `multi-task` / without a GitHub repository |
| `invalid_secret` | 400 | the token cannot be a Secret's value (fewer than 8 characters, a control character) |
| `already_exists` | 409 | an identity id, Project id or `tokenSecret` is taken |
| `not_found` | 404 | no identity or Project with that id |
| `unknown_project` | 400 | the launch names a Project that does not exist |
| `unknown_identity` | 400 | the launch or Project names an identity that does not exist |
| `identity_required` | 400 | the planner Workflow, an epic run or `watch` needs a Git identity with a token and the Session has none |
| `identity_without_token` | 400 | the Session's identity's token Secret is gone (deleted by hand, or the identity was deleted) |
| `unknown_environment` | 400 | a Project or a launch names an Environment that does not exist |
| `unknown_skill` | 400 | a Project or a launch names a skill that is not in the Skill library |
| `unknown_secret` | 400 | a Project or a launch grants a Secret that is not stored |
| `unknown_agent_definition`, `invalid_agent_definition`, `role_mismatch` | 400 | a Project's or launch's Slot binding names a definition that is missing, malformed, or has another Role than the Slot |
| `unknown_compaction_strategy`, `invalid_compaction_option`, `compaction_model_required` | 400 | a Slot binding names a Compaction strategy or option that does not exist, or a strategy that needs a compaction model and has none |
| `invalid_recipient` | 400 | a recipient is not a plain email address |
| `invalid_source` | 400 | the Project's `repo.url` or branch is not one the `clone` source accepts |
| `source_unavailable` | 502 | the clone failed for the network, the server or its timeout; the same launch may work later (a mention is tried again) |
| `unsupported_model` | 400 | a Project's or Slot's model names a Provider or model that does not exist |
| `epic_not_found` | 400 | no open issue of that repository carries the label `epic/<slug>` |
| `github_api_error` | 502 | the GitHub API answered an error while reading the epic, an issue or a watched resource |
| `issue_not_found` | 400 | an issue-URL prompt names an issue the API answered `404` for |
| `issue_identity_required` | 400 | an issue-URL prompt was given to a Session with no identity to fetch it with |
| `invalid_reference` | 400 | a `watch` or binding reference is malformed or names the wrong kind of resource |
| `binding_not_found` | 400 | the API answered `404` for the pull request or issue a `watch` names |
| `already_bound` | 409 | at most one Agent is bound to that pull request or issue (across every Session) |
| `agent_already_bound` | 409 | that Agent already holds a Binding of the same kind (one pull request Binding and one issue Binding per Agent) |
| `method_not_allowed` | 405 | wrong method for the route |

## 11. Checklist

- [ ] The bot user exists, is a collaborator with **Write** on the repository.
- [ ] A token of the bot account of the kind section 3 says works for your
      repository: classic with `repo` (and `workflow`), in most cases.
- [ ] A Git identity on `#/identities` (or `POST /api/git-identities`) whose
      `login` is the bot's login and `hasToken` is true; `host` is
      `github.com`.
- [ ] An Environment whose Dockerfile installs `git` and `gh`.
- [ ] Branch protection on `main`: pull request required, review required, no
      bypass, only you can push, auto-merge off.
- [ ] A Project on `#/projects` (or `POST /api/projects`) with the repository
      URL and branch, that Environment, the identity, a model, your Allowlist
      and your recipients.
- [ ] `POST /api/git-identities/{id}/check` with that Project answers `ok`.
- [ ] A first launch in the Project with an issue URL as the prompt; the
      Session's Container pushes its branch, opens a pull request, and you can
      see `pr_ready` in `GET /api/notifications` and the Pull requests section
      in the notification email.
