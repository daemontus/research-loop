/**
 * Does GitHub work? What `GET /api/github/status` reports about the poller,
 * what `POST /api/git-identities/{id}/check` asks GitHub about one Git
 * identity, and the words of the notice the Owner gets when GitHub keeps
 * refusing one. None of it ever carries a token.
 */
import { errorMessage } from "../errors.ts";
import type {
  GitHubIdentityStatus,
  GitHubStatusResponse,
  GitIdentity,
  GitIdentityCheck,
  Project,
} from "../schema.ts";
import { GitHubApiError, parseGitHubRepo, type GitHubApiClient } from "./api.ts";
import type { EventSource } from "./event-source.ts";
import type { ResolvedGitIdentity } from "./identity.ts";
import { PollingEventSource, type AccessProblem, type IdentityPollStatus } from "./poller.ts";

function stateOf(identity: GitIdentity, polled: IdentityPollStatus | undefined): GitHubIdentityStatus["state"] {
  if (!identity.hasToken || polled === undefined) return "idle";
  if (polled.authenticationFailures > 0) return "unauthorized";
  if (polled.lastError !== null && (polled.lastSuccessAt === null || polled.lastError.at > polled.lastSuccessAt)) {
    return "failing";
  }
  return polled.lastSuccessAt === null ? "waiting" : "ok";
}

/** What the Factory reads on GitHub, per Git identity. An identity nothing is read as is listed too. */
export function githubStatus(source: EventSource, identities: readonly GitIdentity[]): GitHubStatusResponse {
  const poller = source instanceof PollingEventSource ? source : null;
  const polled = new Map((poller?.status() ?? []).map((entry) => [entry.identity, entry]));
  return {
    eventSource: source.name,
    intervalSeconds: poller === null ? null : Math.round(poller.intervalMs / 1000),
    identities: identities.map((identity) => {
      const entry = polled.get(identity.id);
      const limit = entry?.rateLimit ?? null;
      return {
        identity: identity.id,
        login: identity.login,
        hasToken: identity.hasToken,
        state: stateOf(identity, entry),
        lastSuccessAt: entry?.lastSuccessAt ?? null,
        lastError: entry?.lastError ?? null,
        nextPollAt: entry?.nextPollAt ?? null,
        authenticationFailures: entry?.authenticationFailures ?? 0,
        rateBudget:
          limit === null ? null : { limit: limit.limit, remaining: limit.remaining, resetAt: limit.resetAt },
        lastCycleRequests: entry?.requests ?? 0,
        lastCycleChargedRequests: entry?.chargedRequests ?? 0,
        repositories: entry?.repositories ?? [],
      };
    }),
  };
}

/** The text of the `github_access` notice. */
export function accessProblemText(problem: AccessProblem): string {
  const { identity } = problem;
  if (problem.kind === "authentication") {
    return (
      `GitHub refuses the token of the Git identity ${JSON.stringify(identity.id)} (@${identity.login}): it has expired ` +
      `or was revoked. Since ${problem.since} no mention of @${identity.login} is seen and no Agent hears about its pull ` +
      "requests. Store a new token for the identity; what happened in the meantime is read then."
    );
  }
  return (
    `GitHub answers ${String(problem.status)} when the Git identity ${JSON.stringify(identity.id)} (@${identity.login}) reads ` +
    `the comments of ${problem.repository ?? "a repository"}, since ${problem.since}. Mentions of the bot there are not ` +
    "seen. Check the repository's name in the Project, that the account has access to it, and what its token may read."
  );
}

/** The kind of a GitHub token, from its documented prefix. */
function tokenKindOf(token: string): GitIdentityCheck["tokenKind"] {
  if (token.startsWith("github_pat_")) return "fine-grained";
  if (token.startsWith("ghp_")) return "classic";
  return "other";
}

/**
 * Ask GitHub whether an identity works: who its token belongs to and, given a
 * Project, whether that account can read the Project's repository and push to
 * it. What is wrong comes back in `problems`; this never throws for it.
 */
export async function checkGitIdentity(
  github: GitHubApiClient,
  identity: ResolvedGitIdentity,
  project: Project | null,
): Promise<GitIdentityCheck> {
  const problems: string[] = [];
  const result: GitIdentityCheck = {
    identity: identity.identity.id,
    ok: false,
    login: identity.login,
    tokenLogin: null,
    tokenKind: null,
    scopes: null,
    repository: null,
    problems,
  };
  const { token } = identity;
  if (token === null || token === "") {
    problems.push("The identity has no token stored: edit it and paste one.");
    return result;
  }
  result.tokenKind = tokenKindOf(token);
  try {
    const owner = await github.getTokenOwner({ token });
    result.tokenLogin = owner.login;
    result.scopes = owner.scopes;
    if (owner.login.toLowerCase() !== identity.login.toLowerCase()) {
      problems.push(
        `The token belongs to @${owner.login}, not to @${identity.login}: comments and pull requests would be ` +
          `@${owner.login}'s, and the Factory would answer to mentions of @${identity.login}.`,
      );
    }
    if (result.tokenKind === "classic" && owner.scopes !== null && !owner.scopes.includes("repo")) {
      problems.push(
        "The token has no `repo` scope" +
          `${owner.scopes.includes("public_repo") ? " (only `public_repo`: private repositories are out of reach)" : ""}.`,
      );
    }
  } catch (error) {
    problems.push(
      error instanceof GitHubApiError && error.status === 401
        ? "GitHub refuses the token (401): it has expired, was revoked, or was not copied whole."
        : `GitHub could not be asked who the token belongs to: ${errorMessage(error)}.`,
    );
    return result;
  }
  const slug = project === null ? null : parseGitHubRepo(project.repo.url);
  if (project !== null && slug === null) {
    problems.push(`The Project's repository ${project.repo.url} is not on github.com, so there is nothing to check there.`);
  }
  if (slug !== null) {
    try {
      const repository = await github.getRepository(slug.owner, slug.repo, { token });
      result.repository = { ...slug, readable: true, push: repository.push };
      if (repository.push === false) {
        problems.push(
          `@${result.tokenLogin} may not push to ${slug.owner}/${slug.repo}: add the account as a collaborator with ` +
            "write access (and accept the invitation as that account).",
        );
      }
    } catch (error) {
      result.repository = { ...slug, readable: false, push: null };
      problems.push(
        error instanceof GitHubApiError && (error.status === 404 || error.status === 403)
          ? `GitHub answers ${String(error.status)} for ${slug.owner}/${slug.repo}: the repository does not exist, the ` +
              "account has no access to it, or the token does not cover it."
          : `${slug.owner}/${slug.repo} could not be read: ${errorMessage(error)}.`,
      );
    }
  }
  result.ok = problems.length === 0;
  return result;
}
