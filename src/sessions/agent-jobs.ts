/**
 * Background Jobs of Agents: starting, killing and following them, and telling the Agent when one is over.
 */
import fs from "node:fs";
import type { Container } from "../container/types.ts";
import type { FactoryEventSink } from "../daemon/events.ts";
import type { FactoryStore, JobRow, SessionRow } from "../daemon/store.ts";
import { errorMessage, notFound } from "../errors.ts";
import {
  JOB_ALIVE_SCRIPT,
  JOB_KILL_WAIT_MS,
  JOB_START_TIMEOUT_MS,
  type JobLogQuery,
  commandExcerpt,
  formatJobOutput,
  jobCompletionMessage,
  jobContainerFile,
  jobFiles,
  jobLogPath,
  jobRunnerArgv,
  jobSignalScript,
  jobStatusText,
  readExitCode,
  readJobLog,
  readJobPid,
} from "../jobs/jobs.ts";
import { JobWatcher, type WatchedJob } from "../jobs/watcher.ts";
import type { Job, JobStatus } from "../schema.ts";
import { SecretsService } from "../secrets/service.ts";
import { failureText } from "../tools/generic.ts";
import type { JobToolAgent } from "../tools/jobs.ts";
import { EventBus } from "./bus.ts";
import type { AgentRun, RunningSession } from "./running.ts";

/**
 * Wait for `promise`, but no longer than `ms`. The timer is cleared as soon as
 * the promise settles, so a bounded wait never keeps the process alive: a
 * daemon that has stopped its Sessions must be able to exit at once.
 */
export async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise, timeout]);
  if (timer !== undefined) clearTimeout(timer);
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Wait for a Job's pid file to appear (ticket 24): the runner writes it as soon
 * as it has started the command. Null when there is still none after `ms`.
 */
export async function waitForPid(pidFile: string, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const pid = readJobPid(pidFile);
    if (pid !== null) return pid;
    if (Date.now() >= deadline) return null;
    await sleepMs(50);
  }
}

/**
 * Wait for a Job's exit file (ticket 24): the runner writes it when the command
 * has ended. Null when there is still none after `ms`.
 */
export async function waitForExitCode(exitFile: string, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const code = readExitCode(exitFile);
    if (code !== null) return code;
    if (Date.now() >= deadline) return null;
    await sleepMs(50);
  }
}

/** What AgentJobs asks of the Factory. */
export interface AgentJobsHost {
  requireAgentKey(slot: string): void;
  requireSession(id: string): SessionRow;
  checkStopped(running: RunningSession): void;
  rearmIdle(running: RunningSession, agent: AgentRun): void;
}

/** What AgentJobs works with: the Factory's own parts. */
export interface AgentJobsDeps {
  home: string;
  store: FactoryStore;
  log: (line: string) => void;
  running: Map<string, RunningSession>;
  secrets: SecretsService;
  events: FactoryEventSink | undefined;
  jobs: JobWatcher;
  bus: EventBus;
}

/** The background Jobs of a Factory's Agents (ticket 24). */
export class AgentJobs {
  readonly #home: string;
  readonly #store: FactoryStore;
  readonly #log: (line: string) => void;
  readonly #running: Map<string, RunningSession>;
  readonly #secrets: SecretsService;
  readonly #events: FactoryEventSink | undefined;
  readonly #jobs: JobWatcher;
  readonly #bus: EventBus;
  readonly #host: AgentJobsHost;

  constructor(deps: AgentJobsDeps, host: AgentJobsHost) {
    this.#home = deps.home;
    this.#store = deps.store;
    this.#log = deps.log;
    this.#running = deps.running;
    this.#secrets = deps.secrets;
    this.#events = deps.events;
    this.#jobs = deps.jobs;
    this.#bus = deps.bus;
    this.#host = host;
  }

  /**
   * Every background Job of one Agent of a Session, oldest first (ticket 24).
   * The Dashboard's agent page reads this, and so does the test of a Job that
   * outlived a restart.
   */
  jobs(sessionId: string, slot: string): Job[] {
    this.#host.requireAgentKey(slot);
    this.#host.requireSession(sessionId);
    if (this.#store.getAgent(sessionId, slot) === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    return this.#store.listJobs(sessionId, slot).map((row) => this.#jobView(row));
  }

  /** One Job of one Agent, as the API reports it, or null. */
  job(sessionId: string, slot: string, id: string): Job | null {
    const row = this.#store.getJob(sessionId, slot, id);
    return row === null ? null : this.#jobView(row);
  }

  /** One Job row as the API reports it. */
  #jobView(row: JobRow): Job {
    return {
      id: row.id,
      sessionId: row.sessionId,
      slot: row.slot,
      command: row.command,
      cwd: row.cwd,
      status: row.status,
      exitCode: row.exitCode,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      logPath: jobLogPath(row.id),
      completionDelivered: row.noticeAt !== null,
    };
  }

  /** Tell the live-event subscribers that one Job changed (ticket 24). */
  publishJob(row: JobRow): void {
    this.#events?.jobUpdated({
      kind: "job.updated",
      sessionId: row.sessionId,
      slot: row.slot,
      job: this.#jobView(row),
    });
  }

  /**
   * Start one background Job of one Agent (ticket 24): a detached `bash`
   * command in the Agent's Container, writing its output to
   * `/scratch/jobs/<id>.log` and its exit code to `/scratch/jobs/<id>.exit`.
   * The call returns the Job as soon as the command has started — it never
   * waits for it. The Job is recorded first, so an idle grace period that
   * expires while the command starts cannot stop the Container under it.
   */
  async #startJob(
    running: RunningSession,
    input: { slot: string; container: Container; command: string; cwd: string; slotOverlay: string },
  ): Promise<Job> {
    const sessionId = running.id;
    this.#host.checkStopped(running);
    const detached = input.container.execDetached;
    if (detached === undefined) {
      throw new Error("this Container runtime cannot run a command detached, so it cannot start a background Job");
    }
    const id = this.#store.nextJobId(sessionId, input.slot);
    const files = jobFiles(this.#home, sessionId, input.slot, id);
    fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    const row = this.#store.createJob({
      sessionId,
      slot: input.slot,
      id,
      command: input.command,
      cwd: input.cwd,
      startedAt: new Date().toISOString(),
      // What the daemon needs to keep this Job's Container alive across a
      // restart: the host paths of its bind mounts.
      mountPaths: input.container.mounts.map((mount) => mount.host),
      slotOverlay: input.slotOverlay,
    });
    // The runner runs inside the Container, so every path it is given is a
    // Container path: all three files are in the Agent's scratch directory,
    // which is the host directory `files.dir` mounted at /scratch/jobs.
    const argv = jobRunnerArgv({
      log: jobContainerFile(id, "log"),
      exitFile: jobContainerFile(id, "exit"),
      pidFile: jobContainerFile(id, "pid"),
      cwd: input.cwd,
      command: input.command,
    });
    let failure: string | null = null;
    try {
      const result = await detached.call(input.container, argv, { timeoutMs: JOB_START_TIMEOUT_MS });
      if (result.exitCode !== 0) failure = failureText(result);
    } catch (error) {
      failure = errorMessage(error);
    }
    if (failure !== null) {
      this.#store.deleteJob(sessionId, input.slot, id);
      throw new Error(`could not start the background Job: ${failure}`);
    }
    this.#jobs.track({
      sessionId,
      slot: input.slot,
      id,
      exitFile: files.exitFile,
      container: input.container.name,
    });
    this.#log(
      `session ${sessionId}: ${input.slot} started background job ${id} (${commandExcerpt(input.command, 60)})`,
    );
    this.publishJob(row);
    return this.#jobView(row);
  }

  /**
   * Stop one running Job (ticket 24): SIGTERM to its whole process group
   * inside the Container, then SIGKILL if it is still there a couple of
   * seconds later, and `job_kill` returns once the command is gone. The Job
   * becomes `killed` with whatever exit code the runner recorded (143 for a
   * SIGTERM, 137 for a SIGKILL); no completion message follows, because the
   * tool result is the report.
   */
  async #killJob(
    sessionId: string,
    slot: string,
    container: Container,
    job: Job,
  ): Promise<{ ok: boolean; message: string }> {
    if (job.status !== "running") {
      return { ok: true, message: `${job.id} is already over: ${jobStatusText(job)}. Nothing to kill.` };
    }
    const files = jobFiles(this.#home, sessionId, slot, job.id);
    // It may have ended between the Agent's read and this call.
    const early = readExitCode(files.exitFile);
    if (early !== null) {
      const ended = this.finishJob({ sessionId, slot, id: job.id }, early === 0 ? "exited" : "failed", early);
      return {
        ok: true,
        message: `${job.id} had already finished before the kill: ${jobStatusText(
          ended === null ? job : this.#jobView(ended),
        )}.`,
      };
    }
    const pid = await waitForPid(files.pidFile, 1_000);
    if (pid === null) {
      // No pid file: the runner never got as far as starting the command (its
      // Container is gone, or it died before writing the file).
      const late = readExitCode(files.exitFile);
      if (late !== null) {
        const ended = this.finishJob({ sessionId, slot, id: job.id }, late === 0 ? "exited" : "failed", late);
        return {
          ok: true,
          message: `${job.id} had already finished: ${jobStatusText(ended === null ? job : this.#jobView(ended))}.`,
        };
      }
      return {
        ok: false,
        message:
          `could not stop ${job.id}: it has no process to signal (it never wrote a pid file — its Container ` +
          "may be gone). job_status shows what is known about it.",
      };
    }
    // The kill owns this Job from here: the exit file the signal produces is
    // this call's to read, so the watcher stops watching before the signal goes
    // out. Its tick could otherwise land between the runner's exit file and
    // the code read below and record the Job as `failed`. A Job that survives
    // the kill is watched again.
    this.#jobs.untrack(sessionId, slot, job.id);
    const watchAgain = (): void => {
      this.#jobs.track({ sessionId, slot, id: job.id, exitFile: files.exitFile, container: container.name });
    };
    let code: number | null = null;
    try {
      await container.exec(["bash", "-c", jobSignalScript("TERM"), "pat-a-mat", String(pid)], { timeoutMs: 15_000 });
    } catch (error) {
      this.#log(`session ${sessionId}: could not signal job ${job.id}: ${errorMessage(error)}`);
    }
    code = await waitForExitCode(files.exitFile, JOB_KILL_WAIT_MS);
    if (code === null) {
      // SIGTERM did not end it: SIGKILL the whole process group.
      try {
        await container.exec(["bash", "-c", jobSignalScript("KILL"), "pat-a-mat", String(pid)], { timeoutMs: 15_000 });
      } catch (error) {
        this.#log(`session ${sessionId}: could not SIGKILL job ${job.id}: ${errorMessage(error)}`);
      }
      code = await waitForExitCode(files.exitFile, JOB_KILL_WAIT_MS);
    }
    if (code === null) {
      // No exit file even after SIGKILL: the runner died with the command, or
      // the Container went away. Ask the Container whether the group is gone.
      let alive = false;
      try {
        const check = await container.exec(["bash", "-c", JOB_ALIVE_SCRIPT, "pat-a-mat", String(pid)], {
          timeoutMs: 15_000,
        });
        alive = check.exitCode === 0;
      } catch {
        alive = false;
      }
      if (alive) {
        watchAgain();
        return {
          ok: false,
          message: `could not stop ${job.id}: its process group ${String(pid)} is still alive in the Container`,
        };
      }
    }
    this.finishJob({ sessionId, slot, id: job.id }, "killed", code);
    this.#log(
      `session ${sessionId}: ${slot} killed background job ${job.id} (exit code ${code === null ? "unknown" : String(code)})`,
    );
    return {
      ok: true,
      message:
        `killed ${job.id}` +
        (code === null ? " (its process group is gone; no exit code was recorded)" : ` (exit code ${String(code)})`) +
        ". Its output is still in the log; no completion message will follow.",
    };
  }

  /**
   * Record that a Job ended — or was declared over — and tell the Dashboard.
   * Only a running Job is finished; a second call (a race between the exit
   * file and a liveness check) changes nothing and returns null.
   */
  finishJob(
    job: { sessionId: string; slot: string; id: string },
    status: JobStatus,
    exitCode: number | null,
  ): JobRow | null {
    const current = this.#store.getJob(job.sessionId, job.slot, job.id);
    this.#jobs.untrack(job.sessionId, job.slot, job.id);
    if (current === null || current.status !== "running") return null;
    const row = this.#store.finishJob(job.sessionId, job.slot, job.id, {
      status,
      exitCode,
      finishedAt: new Date().toISOString(),
    });
    if (row !== null) {
      this.publishJob(row);
      // A Job that ended is an event on the bus (ticket 25): an Agent waiting
      // for `job_completed` is woken by it, with this Job's completion message.
      this.#bus.publish({ kind: "job_completed", sessionId: job.sessionId, agent: job.slot, ref: row.id });
    }
    return row;
  }

  /** A watched Job's exit file appeared: it ended with that exit code. */
  jobEnded(job: WatchedJob, exitCode: number): void {
    const row = this.finishJob(job, exitCode === 0 ? "exited" : "failed", exitCode);
    if (row === null) return;
    this.#log(
      `session ${job.sessionId}: ${job.slot} background job ${job.id} ended with exit code ${String(exitCode)}`,
    );
    this.#afterJobEnded(job.sessionId, job.slot);
  }

  /** A watched Job's Container is gone and no exit file ever appeared: its process died with it. */
  jobLost(job: WatchedJob): void {
    const row = this.finishJob(job, "interrupted", null);
    if (row === null) return;
    this.#log(
      `session ${job.sessionId}: ${job.slot} background job ${job.id} was interrupted: its Container is gone`,
    );
    this.#afterJobEnded(job.sessionId, job.slot);
  }

  /**
   * A Job ended: an Agent that was idle with a live Job may now have no live
   * Job left, so the idle grace period starts again and its Container is
   * stopped when it runs out — a Container is never stopped **while** a Job is
   * alive, and it is not kept for ever once the Job is over (ticket 24).
   */
  #afterJobEnded(sessionId: string, slot: string): void {
    const running = this.#running.get(sessionId);
    if (running === undefined || running.closed || running.aborted) return;
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined || !agent.idle) return;
    this.#host.rearmIdle(running, agent);
  }

  /**
   * One Agent's Container is gone: a Job of it that was still marked running
   * died with it (ticket 24). Interrupted, with no exit code; the Agent is
   * told at its next turn boundary.
   */
  interruptAgentJobs(sessionId: string, slot: string, why: string): void {
    for (const row of this.#store.listRunningJobs(sessionId)) {
      if (row.slot !== slot) continue;
      const ended = this.finishJob(row, "interrupted", null);
      if (ended === null) continue;
      this.#log(`session ${sessionId}: background job ${row.id} was interrupted: ${why}`);
      this.#afterJobEnded(sessionId, row.slot);
    }
  }

  /**
   * Every running Job of a Session is declared interrupted: its Container is
   * being removed (or is gone), so the command died with it. Nothing is
   * announced to an Agent of a Session that is already over.
   */
  interruptSessionJobs(sessionId: string, why: string): void {
    for (const row of this.#store.listRunningJobs(sessionId)) {
      const ended = this.finishJob(row, "interrupted", null);
      if (ended === null) continue;
      this.#log(`session ${sessionId}: background job ${row.id} was interrupted: ${why}`);
      this.#afterJobEnded(sessionId, row.slot);
    }
  }

  /** The Job facade one Agent's Job tools act through (ticket 24). */
  jobToolAgent(running: RunningSession, slot: string, container: Container, slotOverlay: string): JobToolAgent {
    const sessionId = running.id;
    const view = (id: string): Job | null => {
      const row = this.#store.getJob(sessionId, slot, id);
      return row === null ? null : this.#jobView(row);
    };
    return {
      start: async (command, cwd) =>
        await this.#startJob(running, { slot, container, command, cwd, slotOverlay }),
      list: () => this.#store.listJobs(sessionId, slot).map((row) => this.#jobView(row)),
      find: (id) => view(id),
      output: (job, query: JobLogQuery) => {
        const files = jobFiles(this.#home, sessionId, slot, job.id);
        const read = readJobLog(files.log, query);
        // The Session's Secrets are replaced before the text is cut into
        // lines, and the Job tools' wrapper redacts once more on the way out.
        return this.#secrets.redactAll(formatJobOutput(job, query, read));
      },
      kill: async (job) => await this.#killJob(sessionId, slot, container, job),
    };
  }

  /**
   * The Agent's oldest Job whose completion message has not reached its
   * transcript, or null. A Job whose completion entry is already in the
   * transcript was delivered before a crash: it is marked delivered and never
   * sent a second time.
   */
  pendingJobNotice(running: RunningSession, slot: string): JobRow | null {
    if (running.closed || running.aborted) return null;
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined) return null;
    for (const job of this.#store.pendingJobNotices(running.id, slot)) {
      if (agent.entries.some((entry) => entry.jobId === job.id)) {
        this.#store.markJobNoticeDelivered(running.id, slot, job.id);
        continue;
      }
      return job;
    }
    return null;
  }

  /** What `bash` with `background: true` returns: the Job's id and where its log is. */
  startedJobText(job: Job): string {
    return (
      `Started background job ${job.id} (log: ${job.logPath}).\n` +
      "It runs detached in this Container, in the working directory this call used. You will get a message when it " +
      `finishes; meanwhile job_status {"job_id": "${job.id}"} shows it, job_output reads its output and ` +
      "job_kill stops it."
    );
  }

  /** The completion message of one Job, as the Agent receives it (a Secret's value is redacted). */
  jobNoticeText(row: JobRow): string {
    return this.#secrets.redactAll(
      jobCompletionMessage({
        id: row.id,
        command: row.command,
        status: row.status,
        exitCode: row.exitCode,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        logPath: jobLogPath(row.id),
      }),
    );
  }
}
