/**
 * Shared typebox schemas.
 *
 * These are the single source of truth for shapes that cross a seam: the REST
 * API (and the CLI that talks to it), the SQLite store and the Dashboard.
 * Later tickets add the Session, Agent, Environment, Secret and Project records
 * here.
 */
import { Type, type Static } from "typebox";

/** `GET /api/health`: the daemon's liveness and identity. */
export const HealthResponse = Type.Object(
  {
    status: Type.Literal("ok"),
    name: Type.String({ description: "package name, always `pat-a-mat`" }),
    version: Type.String({ description: "daemon version, read from package.json" }),
    startedAt: Type.String({ format: "date-time" }),
    uptimeSeconds: Type.Number({ minimum: 0 }),
  },
  { $id: "HealthResponse", additionalProperties: false },
);
export type HealthResponse = Static<typeof HealthResponse>;

/** Error body of every failed API request. */
export const ApiError = Type.Object(
  {
    error: Type.Object(
      {
        code: Type.String({ description: "machine-readable error code, e.g. `unauthorized`" }),
        message: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { $id: "ApiError", additionalProperties: false },
);
export type ApiError = Static<typeof ApiError>;

/**
 * One configuration record: a named setting the Operator changes in the
 * Dashboard or the CLI. `value` is JSON text, so a record holds any shape.
 */
export const ConfigRecord = Type.Object(
  {
    key: Type.String({ minLength: 1, description: "dotted setting name, e.g. `factory.diskGuardGb`" }),
    value: Type.String({ description: "the setting, JSON-encoded" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "ConfigRecord", additionalProperties: false },
);
export type ConfigRecord = Static<typeof ConfigRecord>;

/** The configuration records the Factory itself owns. */
export const FactoryConfig = Type.Object(
  {
    version: Type.String({ description: "version of the pat-a-mat Factory that wrote the record" }),
  },
  { $id: "FactoryConfig", additionalProperties: false },
);
export type FactoryConfig = Static<typeof FactoryConfig>;
