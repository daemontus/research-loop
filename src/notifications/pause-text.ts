/**
 * Why a Session is paused, in the words the inbox, the emails and the Dashboard
 * share. The Dashboard bundles this file, so it imports nothing at runtime. The
 * reason is any string: a reason this build has no words for still gets a
 * sentence.
 */

/** What a paused Session's badge says. */
export function pauseLabel(reason: string | null): string {
  switch (reason) {
    case null:
    case "operator":
      return "paused";
    case "disk_guard":
      return "paused by the disk guard";
    case "token_budget":
      return "paused by the token budget";
    case "review_limit":
      return "paused by the review-rejection limit";
    case "provider_unavailable":
      return "paused: Provider unavailable";
    case "agent_stuck":
      return "paused: Agent stuck";
    default:
      return `paused (${reason.replace(/_/g, " ")})`;
  }
}

/** Why the Session is paused, as the rest of a sentence; `detail` is the Session's `pauseDetail`. */
export function pauseWhy(reason: string | null | undefined, detail: string | null = null): string {
  return detail === null || detail === "" ? pauseCause(reason) : `${pauseCause(reason)} (${detail})`;
}

function pauseCause(reason: string | null | undefined): string {
  switch (reason) {
    case "disk_guard":
      return "the Factory paused it because free disk space fell below the disk guard's threshold";
    case "token_budget":
      return "the Session reached its token budget";
    case "review_limit":
      return "its reviewer rejected the work as often as the Session's review-rejection limit allows";
    case "provider_unavailable":
      return "a Provider refused or failed its model requests";
    case "agent_stuck":
      return "one of its Agents stopped making progress";
    case "operator":
      return "the Operator paused it";
    default:
      return "the Factory paused it";
  }
}

/** What the Operator can do about it. */
export function pauseAdvice(reason: string | null | undefined): string {
  switch (reason) {
    case "token_budget":
      return "Raise its token budget to let it carry on, or abort it.";
    case "review_limit":
      return "Resume it to let the work go on, or abort it.";
    case "provider_unavailable":
      return "Check the Provider's key, credit and model, then resume: the Agent repeats the failed request and no work is lost.";
    case "agent_stuck":
      return "Read its transcript, send it a message if it needs help, then resume it.";
    case "disk_guard":
      return "Free some disk space, then resume the Session.";
    default:
      return "Resume the Session when you want it to carry on.";
  }
}
