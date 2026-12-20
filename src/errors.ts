/**
 * Errors that cross the Factory's seams.
 *
 * `FactoryError` carries the HTTP status and machine-readable code that the
 * daemon's API turns into an `ApiError` body (see `docs/v2/api.md`), so the
 * same failure reads the same way whether it came from a route, the store or
 * a Workflow.
 */

/** An error with an API status and a stable, machine-readable code. */
export class FactoryError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "FactoryError";
    this.status = status;
    this.code = code;
  }
}

/** 400: the request itself is malformed or asks for something unsupported. */
export function badRequest(code: string, message: string): FactoryError {
  return new FactoryError(400, code, message);
}

/** 404: nothing with that id exists. */
export function notFound(message: string): FactoryError {
  return new FactoryError(404, "not_found", message);
}

/** 409: the request is well formed but not allowed in the current state. */
export function conflict(code: string, message: string): FactoryError {
  return new FactoryError(409, code, message);
}

/** The message of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
