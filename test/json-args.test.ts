/**
 * The ported malformed-JSON tool-argument recovery (v1's json-args).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import {
  closeUnbalancedJson,
  withJsonArgRecovery,
  type PreparerTool,
} from "../src/tools/json-args.ts";

/** A tool shaped like the ones the Factory builds: a schema with an array parameter. */
type TestTool = PreparerTool & {
  description: string;
  parameters: object;
  execute: () => Promise<{ content: []; details: {} }>;
};

function planTool(): TestTool {
  return {
    name: "submit_plan",
    description: "Submit a plan.",
    parameters: Type.Object({
      rationale: Type.String(),
      goals: Type.Array(Type.Object({ id: Type.String(), acceptance: Type.Array(Type.String()) })),
    }),
    execute: async () => ({ content: [], details: {} }),
  };
}

const tool = withJsonArgRecovery(planTool());

/** Run a tool call through the same steps as pi-agent-core: prepare, then validate. */
function prepareAndValidate(t: typeof tool, args: unknown): Record<string, unknown> {
  const prepared = t.prepareArguments === undefined ? args : t.prepareArguments(args);
  return validateToolArguments(t, {
    type: "toolCall",
    id: "1",
    name: t.name,
    arguments: prepared as JsonObject,
  }) as Record<string, unknown>;
}

test("a stringified array missing its final bracket is repaired", () => {
  // A truncated payload: the closing "]" of the array was dropped.
  const truncated = {
    rationale: "encoding test",
    goals: '[{"id": "G1", "acceptance": ["a", "b"]}, {"id": "G2", "acceptance": ["c"]}',
  };
  assert.throws(() => JSON.parse(truncated.goals));
  // Without the hook pi-ai rejects the string with an unhelpful error.
  assert.throws(
    () =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "1",
        name: tool.name,
        arguments: truncated,
      }),
    /goals/,
  );
  const prepared = tool.prepareArguments?.(truncated) as Record<string, unknown>;
  assert.ok(Array.isArray(prepared.goals), "the string became an array");
  const out = prepareAndValidate(tool, truncated);
  assert.equal((out.goals as Array<{ id: string }>).length, 2);
  assert.equal((out.goals as Array<{ id: string }>)[1]?.id, "G2");
});

test("a well-formed stringified array is parsed", () => {
  const out = prepareAndValidate(tool, {
    rationale: "r",
    goals: JSON.stringify([{ id: "G1", acceptance: ["a"] }]),
  });
  assert.deepEqual((out.goals as Array<{ id: string }>).map((goal) => goal.id), ["G1"]);
});

test("proper arrays are left untouched", () => {
  const args = { rationale: "r", goals: [{ id: "G1", acceptance: ["a"] }] };
  assert.equal(tool.prepareArguments?.(args), args);
});

test("an unrecoverable string gets an actionable error", () => {
  assert.throws(
    () => tool.prepareArguments?.({ rationale: "r", goals: '[{"id": "G1", "acceptance": ["unterminated' }),
    /Parameter "goals" of submit_plan must be a JSON array.*not a size limit/s,
  );
  assert.throws(() => tool.prepareArguments?.({ rationale: "r", goals: '{"id": "G1"}' }), /wrong type/);
});

test("tools without structured parameters get no hook", () => {
  const plain: PreparerTool = withJsonArgRecovery({
    name: "read_file",
    parameters: Type.Object({ path: Type.String() }),
  });
  assert.equal(plain.prepareArguments, undefined);
  const prepare = (args: unknown): unknown => args;
  const already: PreparerTool = { name: "x", parameters: planTool().parameters, prepareArguments: prepare };
  assert.equal(withJsonArgRecovery(already).prepareArguments, prepare);
});

test("closeUnbalancedJson closes only plain truncations", () => {
  assert.equal(closeUnbalancedJson('[{"a": ["x]"]}'), '[{"a": ["x]"]}]');
  assert.equal(closeUnbalancedJson('[{"a": 1]'), null, "mismatched closer");
  assert.equal(closeUnbalancedJson('[{"a": "open'), null, "unterminated string");
  assert.equal(closeUnbalancedJson("[1]"), null, "nothing to close");
});
