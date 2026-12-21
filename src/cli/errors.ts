/**
 * The errors a `pat-a-mat` command can fail with, and the exit codes they map
 * to: `0` success, `1` an API or other error, `2` a wrong command line.
 */

/** The command line itself is wrong: an unknown option, a missing or conflicting argument. Exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** A command could not do its work: an unreachable Factory, a missing token, a file. Exit code 1. */
export class CliError extends Error {
  /** The process exit code (1 unless the error says otherwise). */
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** The daemon answered a request with an ApiError (`{ error: { code, message } }`). Exit code 1. */
export class ApiRequestError extends CliError {
  /** The stable, machine-readable code of the ApiError, e.g. `not_found`. */
  readonly code: string;
  /** The HTTP status the daemon answered with. */
  readonly status: number;
  /** The error body as the daemon sent it. */
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(`${code}: ${message} (HTTP ${status})`, 1);
    this.name = "ApiRequestError";
    this.code = code;
    this.status = status;
    this.body = body;
  }
}
