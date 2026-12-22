# The GitHub API client is one injected-base-URL seam, and credentials reach git and gh only through the environment

Ticket 30 puts two things between the Factory and GitHub: the **REST API
client** (`src/github/api.ts`) and the **credential delivery** that makes `git`
and `gh` work inside a Container. Both are decided here because tickets 31–34
build on them.

**The client.** One small class, `GitHubApiClient`, owns every request: the URL
it builds, the headers it sends, the token it carries and the errors it turns a
failure into. Its **base URL is injected** — `FactoryOptions.githubApiUrl`, else
`PAT_A_MAT_GITHUB_API_URL`, else the real `https://api.github.com` — so tests
point it at a loopback fake server that records the requests, checks the
`Authorization` header and serves canned JSON. Polling (`EventSource`, ticket
31), issue and label creation (ticket 32) and the epic's dependency graph
(ticket 33) add methods to this client rather than opening their own HTTP
paths. **No test code path falls back to the real base URL.**

**The credential.** A Git identity's fine-grained token is a **named Secret**
(ticket 09): its name is the environment variable (`GH_TOKEN` by default) and
its value is never returned by the API, never stored in SQLite, and is redacted
literally (`[REDACTED:<NAME>]`) everywhere a value can surface. It reaches the
two programs that need it **through the environment of the process that needs
it, and nothing else**:

- **inside a Container**, the value is on each `podman exec` (`--env NAME`,
  ticket 09's mechanism), together with `GH_TOKEN`, the git author variables
  and the credential helper delivered as git configuration from the environment
  (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` / `GIT_CONFIG_VALUE_0`). The helper
  is a shell snippet that answers `get` for the identity's host with
  `username=<login>` and `password=$GH_TOKEN`, and does nothing for `store` and
  `erase`;
- **for the host-side clone**, the same configuration and the token ride in the
  clone process's environment through `SourceOptions.credentials` (ticket 07's
  seam).

## Considered Options

- **A per-Session gitconfig file mounted read-only, or
  `credential.helper = store` with `.git-credentials`.** A file would carry the
  helper but not the token (still an env var), and `store` would write the
  token into a file in the Sandbox. Rejected: a file is one more thing to mount
  and to clean, and `store` is a new leak path. Environment-only delivery needs
  neither.
- **`git clone -c http.extraheader="Authorization: Bearer …"`** for the host
  clone. Simple, and wrong: the token would be on the clone's argv, which `ps`
  and `/proc/<pid>/cmdline` show to every user on the machine.
- **`GIT_ASKPASS` pointing at a script** that prints the token. Works for git,
  but needs a file, and `gh` still needs `GH_TOKEN`; the credential helper
  already speaks the protocol git prefers.
- **Fetching the issue from the real GitHub in a test, or letting the base URL
  default in tests.** Rejected outright: no test may contact GitHub.

## Consequences

- A Session with a Git identity is authenticated for `git` and `gh` with no
  login step; the Environment image only has to ship `git` and `gh`.
- The credential helper answers only for the identity's host, so a repository
  that points at another host is refused rather than handed the bot's token.
- The token's residual channels are the ones ticket 09 documents (a value an
  Agent writes into its Sandbox, a transformed value) plus the environment of
  the exec that needs it — an Agent can print its own `$GH_TOKEN`, and that
  output is redacted before it is stored.
- A token rotation applies to the next tool exec and the next clone, because
  the value is read from the secrets file per use, never cached in a Session.
- The end-to-end proof of the credential path is an HTTP remote that demands
  Basic auth (`git http-backend` behind a small server): a local-path clone
  asks for no credentials at all and would prove nothing.
- Tickets 31–34 extend the client and the identity; they do not open their own
  HTTP paths or their own ways of holding the token.
