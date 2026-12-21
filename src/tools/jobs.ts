/**
 * The Job tools (ticket 24): `job_status`, `job_output` and `job_kill`.
 *
 * Every Agent of a Session has them, beside its generic and control tools, and
 * they only ever reach **that Agent's own Jobs**: a Job id that belongs to
 * another Agent (or does not exist) is a clear error that names the Jobs the
 * Agent does have. Starting a Job is not a tool of its own: `bash` takes
 * `background: true` and returns the Job's id.
 *
 * A Job's output never reaches the model un-redacted: `job_output` reads the
 * log through the Session's redactor, and the wrapper below runs it once more
 * on the way out, exactly like the generic tools (ticket 09).
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import type { Job } from "../schema.ts";
import { Redactor } from "../secrets/redact.ts";
import {
  DEFAULT_JOB_TAIL_LINES,
  MAX_JOB_OUTPUT_LINES,
  commandExcerpt,
  jobStatusText,
  type JobLogQuery,
} from "../jobs/jobs.ts";
import { defineTool, type ToolResultBody } from "./tool.ts";

/** What the Job tools of one Agent do for it: the Factory's per-Agent Job facade. */
export interface JobToolAgent {
  /** Start a background Job of this Agent and return it; throws when it cannot start. */
  start(command: string, cwd: string): Promise<Job>;
  /** This Agent's Jobs, oldest first. */
  list(): Job[];
  /** One of this Agent's Jobs, or null. */
  find(id: string): Job | null;
  /** A Job's log: a tail, or a line range (already redacted). */
  output(job: Job, query: JobLogQuery): string;
  /** Stop a running Job; returns what happened, in a sentence for the Agent. */
  kill(job: Job): Promise<{ ok: boolean; message: string }>;
}

/** Options for building one Agent's Job tools. */
export interface JobToolsOptions {
  agent: JobToolAgent;
  /** The Session's granted Secrets as they are now (ticket 09). */
  redact?: () => Redactor;
}

/** `job-1`, `job-2`, … — the phrase that says where an unknown id came from. */
function unknownJob(agent: JobToolAgent, id: string): Error {
  const ids = agent.list().map((job) => job.id);
  const known = ids.length === 0 ? "this Agent has no background Jobs" : `this Agent's Jobs are ${ids.join(", ")}`;
  return new Error(`no such job ${JSON.stringify(id)}: ${known}. Job ids belong to one Agent.`);
}

/** One line of a `job_status` listing. */
function jobLine(job: Job): string {
  const when =
    job.finishedAt === null
      ? `started ${job.startedAt}`
      : `started ${job.startedAt}, finished ${job.finishedAt}`;
  return `${job.id}  ${jobStatusText(job)}  ${commandExcerpt(job.command, 80)}  (${when})`;
}

/** The tools themselves; the caller wraps them with `withRedaction`. */
export function makeJobTools(options: JobToolsOptions): AgentTool[] {
  const { agent } = options;
  const tools: AgentTool[] = [];

  tools.push(
    defineTool({
      name: "job_status",
      label: "Job Status",
      description:
        "List your background Jobs (the ones `bash` with `background: true` started), or one of them in " +
        "detail: its status (running, exited, failed, killed or interrupted), its exit code once it finished, " +
        "its command and its log path. Only your own Jobs can be read: a Job id belongs to the Agent that " +
        "started it.",
      parameters: Type.Object({
        job_id: Type.Optional(
          Type.String({ description: "The Job's id, e.g. `job-1`. Omit it to list all your Jobs." }),
        ),
      }),
      execute: async (params): Promise<ToolResultBody> => {
        if (params.job_id === undefined || params.job_id.trim() === "") {
          const jobs = agent.list();
          if (jobs.length === 0) return { content: [{ type: "text", text: "You have no background jobs." }], details: {} };
          return {
            content: [{ type: "text", text: `${jobs.length} job${jobs.length === 1 ? "" : "s"}:\n${jobs.map(jobLine).join("\n")}` }],
            details: {},
          };
        }
        const job = agent.find(params.job_id.trim());
        if (job === null) throw unknownJob(agent, params.job_id.trim());
        const lines = [
          `${job.id}: ${jobStatusText(job)}`,
          `command: ${job.command}`,
          `cwd: ${job.cwd}`,
          `started: ${job.startedAt}`,
          `finished: ${job.finishedAt ?? "not yet"}`,
          `log: ${job.logPath}`,
          job.completionDelivered
            ? "its completion message has been delivered to you"
            : job.status === "running"
              ? "it is still running; you will be told when it ends"
              : job.status === "killed"
                ? "you killed it; no completion message was sent for it"
                : "its completion message is waiting for your next turn boundary",
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "job_output",
      label: "Job Output",
      description:
        "Read a background Job's output (its log in your scratch space): the last lines with `tail` (the " +
        `default, ${DEFAULT_JOB_TAIL_LINES} lines, at most ${MAX_JOB_OUTPUT_LINES}), or a line range with ` +
        "`from` and `to` (1-based, inclusive, at most " +
        `${MAX_JOB_OUTPUT_LINES} lines, numbered \`<line>\\t<text>\`). Reads are capped: a tail reads the ` +
        "end of the log and a range its first 1 MiB, so a huge log is never loaded whole; the log file " +
        "itself is in your scratch space if you need more.",
      parameters: Type.Object({
        job_id: Type.String({ description: "The Job's id, e.g. `job-1`." }),
        tail: Type.Optional(
          Type.Number({
            description: `How many lines to take from the end (default ${DEFAULT_JOB_TAIL_LINES}, at most ${MAX_JOB_OUTPUT_LINES}).`,
          }),
        ),
        from: Type.Optional(Type.Number({ description: "1-based first line of a range." })),
        to: Type.Optional(Type.Number({ description: "1-based last line of a range (default from + 499)." })),
      }),
      execute: async (params): Promise<ToolResultBody> => {
        const job = agent.find(params.job_id.trim());
        if (job === null) throw unknownJob(agent, params.job_id.trim());
        if (params.from !== undefined && params.tail !== undefined) {
          throw new Error("give either `tail` or `from`/`to`, not both: a tail reads the end of the log, a range numbered lines.");
        }
        if (params.to !== undefined && params.from === undefined) {
          throw new Error("give `from` with `to`: a line range has both ends (1-based, inclusive).");
        }
        const query: JobLogQuery = {};
        if (params.tail !== undefined) {
          if (!Number.isFinite(params.tail)) throw new Error("`tail` must be a whole number of lines.");
          query.tail = params.tail;
        }
        if (params.from !== undefined) {
          if (!Number.isFinite(params.from)) throw new Error("`from` must be a whole-number line, 1 or more.");
          query.from = params.from;
          if (params.to !== undefined) {
            if (!Number.isFinite(params.to)) throw new Error("`to` must be a whole-number line.");
            query.to = params.to;
          }
        }
        return { content: [{ type: "text", text: agent.output(job, query) }], details: {} };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "job_kill",
      label: "Kill Job",
      description:
        "Stop a running background Job: its whole process group in the Container gets SIGTERM, then SIGKILL " +
        "after a couple of seconds, and `job_kill` returns once the command is gone. Its status becomes " +
        "`killed`; no completion message follows, because this tool result is the report.",
      parameters: Type.Object({
        job_id: Type.String({ description: "The Job's id, e.g. `job-1`." }),
      }),
      execute: async (params): Promise<ToolResultBody> => {
        const job = agent.find(params.job_id.trim());
        if (job === null) throw unknownJob(agent, params.job_id.trim());
        const outcome = await agent.kill(job);
        if (!outcome.ok) throw new Error(outcome.message);
        return { content: [{ type: "text", text: outcome.message }], details: {} };
      },
    }),
  );

  // Every result and every error passes the Session's redactor once more on the
  // way out, exactly as the generic tools do.
  return tools.map((tool) => withRedaction(tool, () => options.redact?.() ?? Redactor.none));
}

/**
 * Wrap a tool so that whatever it returns or throws is redacted: the text
 * blocks of its result and the message of its error. A Session with no granted
 * Secrets (`Redactor.none`) is untouched.
 */
export function withRedaction(tool: AgentTool, redactor: () => Redactor): AgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const redact = redactor();
      if (!redact.active) return await execute(toolCallId, params, signal, onUpdate);
      try {
        const result = await execute(toolCallId, params, signal, onUpdate);
        return {
          ...result,
          content: result.content.map((block) =>
            block.type === "text" ? { ...block, text: redact.text(block.text) } : block,
          ),
        };
      } catch (error) {
        throw new Error(redact.text(error instanceof Error ? error.message : String(error)));
      }
    },
  };
}
