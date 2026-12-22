/**
 * The git credential helper and the git author environment a Git identity
 * gives (ticket 30).
 *
 * **How the token gets to git and `gh`.** The identity's fine-grained token
 * lives in a named Secret, and a Session with an identity is granted it. Every
 * tool exec of such a Session therefore carries the Secret in its environment
 * (`podman exec --env NAME`, ticket 09) — never in the Container's own
 * configuration, never in an argv. On top of that the exec gets:
 *
 * - `GH_TOKEN`, which is what `gh` reads (so `gh` is authenticated without a
 *   `gh auth login` step — the environment image just has to ship `gh`), and
 *   (for a host other than `github.com`) `GH_HOST`;
 * - the git **credential helper**, delivered as git configuration through the
 *   environment (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0=credential.helper`,
 *   `GIT_CONFIG_VALUE_0=<helper>`). No config file is written and the token
 *   never appears in one: the helper is a shell snippet that answers a `get`
 *   for the identity's host with `username=<login>` and `password=$GH_TOKEN`,
 *   reading the token from the environment it was started in;
 * - the git author and committer (`GIT_AUTHOR_NAME`/`EMAIL`,
 *   `GIT_COMMITTER_NAME`/`EMAIL` = the bot), so a commit an Agent makes is
 *   attributed to the bot without touching the repository's config.
 *
 * The same helper is what the **host-side clone** uses (ticket 07's
 * `SourceOptions.credentials`), with the token in the clone process's
 * environment: `git clone` of a remote that answers `401` asks the helper, and
 * the token never reaches `ps`.
 *
 * The helper's other operations (`store`, `erase`) are no-ops that consume
 * their input: the Factory is the credential store, and a value git wants to
 * `store` must not be written anywhere (a repository's `.git/config` or
 * `~/.git-credentials` would be a new place for the token to leak).
 */

import type { CloneCredentials } from "../sandbox/sources.ts";

/** The environment variable `gh` reads its token from, and the default name of the token's Secret. */
const GIT_TOKEN_ENV = "GH_TOKEN";

/** The environment variable `gh` reads its host from. */
const GIT_HOST_ENV = "GH_HOST";

/**
 * The shell snippet that is the credential helper (`credential.helper` with
 * the leading `!`). git calls it as `<snippet> <operation>` with the
 * credential lines on stdin:
 *
 * - `get`: answer with the bot's login and the token from `$GH_TOKEN` when the
 *   request's `host` is the identity's host (a `host:port` form matches its
 *   host alone). Nothing is printed otherwise.
 * - `store` / `erase` / anything else: read stdin and do nothing.
 *
 * Neither the login nor the host may contain shell metacharacters (both are
 * validated upstream), and the token is only ever printed from the
 * environment — it is not part of the snippet.
 */
export function gitCredentialHelperCommand(login: string, host: string): string {
  const quotedHost = `"${host}"`;
  return (
    `!f() { in=$(cat); test "$1" = get || exit 0; h=""; ` +
    `for line in $in; do case "$line" in host=*) h="\${line#host=}" ;; esac; done; ` +
    `h="\${h%%:*}"; test "$h" = ${quotedHost} || exit 0; test -n "$${GIT_TOKEN_ENV}" || exit 0; ` +
    `printf 'username=%s\\npassword=%s\\n' "${login}" "$${GIT_TOKEN_ENV}"; }; f`
  );
}

/** What one Git identity's environment needs. */
interface GitIdentityEnvInput {
  /** The bot's GitHub login: the credential helper's username and the git author name. */
  login: string;
  /** The host the helper answers for, e.g. `github.com`. */
  host: string;
  /** The git commit email (the identity's `email`). */
  email: string;
  /** The bot's commit name (the identity's `name`). */
  name: string;
  /** The token's value, read from its Secret for this exec. */
  token: string;
}

/**
 * The environment a Session with a Git identity gives to one exec, on top of
 * the granted Secrets: `GH_TOKEN` (so `gh` is authenticated whatever the
 * token's Secret is named), `GH_HOST` for a host other than `github.com`, the
 * credential helper's git configuration and the bot's git author identity.
 */
export function gitIdentityEnv(input: GitIdentityEnvInput): Record<string, string> {
  return {
    [GIT_TOKEN_ENV]: input.token,
    ...(input.host === "github.com" ? {} : { [GIT_HOST_ENV]: input.host }),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: gitCredentialHelperCommand(input.login, input.host),
    GIT_AUTHOR_NAME: input.name,
    GIT_AUTHOR_EMAIL: input.email,
    GIT_COMMITTER_NAME: input.name,
    GIT_COMMITTER_EMAIL: input.email,
  };
}

/**
 * The `SourceOptions.credentials` a **host-side clone** of a repository of the
 * identity's host uses (ticket 07's seam): the helper as git configuration
 * through the environment and the token in the clone process's environment.
 * Nothing goes on the clone's argv: `git clone --config http.extraheader=…`
 * would put the token in `ps`.
 */
export function cloneCredentialsFor(input: Omit<GitIdentityEnvInput, "email" | "name">): CloneCredentials {
  return {
    env: {
      [GIT_TOKEN_ENV]: input.token,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: gitCredentialHelperCommand(input.login, input.host),
    },
  };
}
